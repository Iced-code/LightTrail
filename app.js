const express = require('express');
const cors = require('cors');
const path = require('path');
const pool = require('./db');
const http = require('http');
const { WebSocketServer } = require('ws');

const crypto = require('crypto');
const {
    S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { ppid } = require('process');


require('dotenv').config();

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const port = process.env.BACKEND_PORT || 3000;

const bucketName = process.env.AWS_BUCKET_NAME;
const awsRegion = process.env.AWS_REGION || 'us-east-2';

if (!bucketName) {
    throw new Error('AWS_BUCKET_NAME is missing from your .env file');
}
const s3 = new S3Client({
    region: awsRegion
});

const MAX_ATTACHMENT_SIZE = 5 * 1024 * 1024;
const ALLOWED_CONTENT_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf'
]);

app.use(cors({
    origin: "*",
    methods: ["GET", "POST", "DELETE", 'PUT'],
    allowedHeaders: ["Content-Type"]
}));
app.use(express.json());

// Used for testing local HTML files. Likely remove before publishing.
app.use(express.static(path.join(__dirname)));
//app.use(express.static(path.join(__dirname, "testSites")));

/*
broadcasts message for websocket.
*/
function broadcast(data){
    const message = JSON.stringify(data);
    wss.clients.forEach(client => {
        if(client.readyState === client.OPEN){
            client.send(message);
        }
    });
}
wss.on('connection', (ws) => {
    console.log("WebSocket client connection.");
    ws.on('close', () => console.log('WebSocket client disconnected.'))
});

/*
Base test routes.
*/
app.get('/', (req, res) => {
    res.send("Hello world! My first NodeJS Express app.")
});
app.get('/status', (req, res) => {
    const output = {
        message: "testing",
        ok: true
    };
    
    res.json(output);
});

/*
Gets all comments for the specified page_url.
*/
app.get('/comments', async (req, res) => {
    try{
        const { page_url } = req.query;

        const result = await pool.query(
            `SELECT * FROM comments WHERE page_url = $1`,
            [page_url]
        );

        res.json(result.rows);
    } catch (err) {
        console.error("GET /comments:", err);
        res.status(500).send("Server error");
    }
});

/*
Saves comment box info to database.
*/
app.post('/comments', async (req, res) => {
    try{
        const { 
            page_url,
            dom_path,
            selected_text,
            comment_text,
            pos_x,
            pos_y,
            author_id
        } = req.body;

        const result = await pool.query(
            `INSERT INTO comments
            (page_url, dom_path, selected_text, comment_text, pos_x, pos_y, author_id)
            VALUES ($1,$2,$3,$4,$5,$6,$7)
            RETURNING *`,
            [page_url, dom_path, selected_text, comment_text, pos_x, pos_y, author_id]
        );

        const row = result.rows[0];
        broadcast({ type: 'comment_created', comment: row});

        res.json(row);
    } catch (err) {
        console.error("POST /comments:", err);
        res.status(500).send("Server error");
    }
});

/*
Updates comment box info in database.
*/
app.post("/comments/:id", async (req, res) => {
    try{
        const {
            comment_text,
            pos_x,
            pos_y
        } = req.body;

        const result = await pool.query(
            `UPDATE comments
            SET comment_text=$2, pos_x=$3, pos_y=$4
            WHERE id=$1
            RETURNING *`,
            [req.params.id, comment_text, pos_x, pos_y]
        );

        const row = result.rows[0];
        broadcast({ type: 'comment_updated', comment: row});

        res.json(row);
    } catch (err) {
        console.error("POST /comments/:id", err);
        res.status(500).send("Server error");
    }
});

/*
Generates a temporary URL for uploading an attachment directly to S3.
*/
app.post("/comments/:id/attachment-upload-url", async (req, res) => {
    try{
        const {
            filename,
            contentType,
            size
        } = req.body;

        const commentID = req.params.id;

        if(!filename || !ALLOWED_CONTENT_TYPES.has(contentType)){
            return res.status(400).json({
                error: 'Unsupported file type.'
            })
        }

        if(!Number.isInteger(size) || size <= 0 || size > MAX_ATTACHMENT_SIZE){
            return res.status(400).json({
                error: 'File must be between 1 byte and 5 MB.'
            })
        }

        const comment = await pool.query(
            'SELECT id FROM comments WHERE id = $1', [commentID]
        )

        if (comment.rowCount === 0) {
            return res.status(404).json({
                error: 'Comment not found.'
            });
        }

        const extensionByType = {
            'image/jpeg': '.jpg',
            'image/png': '.png',
            'image/webp': '.webp',
            'application/pdf': '.pdf'
        };

        // Generate a random S3 object key.
        const attachmentKey =
            `comments/${commentID}/${crypto.randomUUID()}${extensionByType[contentType]}`;

        const command = new PutObjectCommand({
            Bucket: bucketName,
            Key: attachmentKey,
            ContentType: contentType
        });

        const uploadUrl = await getSignedUrl(
            s3,
            command,
            { expiresIn: 300 }
        );

        res.json({
            uploadUrl,
            attachmentKey,
            expiresIn: 300
        });
    } catch (err) {
        console.error("POST /comments/:id/attachment-upload-url", err);
        res.status(500).json({error: "Could not create upload URL."});
    }
});

/*
Confirms an S3 upload and saves attachment metadata in PostgreSQL.
*/
app.post("/comments/:id/attachment", async (req, res) => {
    try{
        const {
            filename,
            contentType,
            attachmentKey
        } = req.body;

        const commentID = req.params.id;

        const expectedPrefix = `comments/${commentID}/`

        if(!attachmentKey || !attachmentKey.startsWith(expectedPrefix) || !filename || !ALLOWED_CONTENT_TYPES.has(contentType)){
            return res.status(400).json({
                error: 'Invalid attachment information.'
            })
        }

        const headResult = await s3.send(
            new HeadObjectCommand({
                Bucket: bucketName,
                Key: attachmentKey
            })
        );

        if(!headResult.ContentLength || headResult.ContentLength > MAX_ATTACHMENT_SIZE || headResult.ContentLength <= 0 || headResult.ContentType !== contentType){
            await s3.send(
                new DeleteObjectCommand({
                    Bucket: bucketName,
                    Key: attachmentKey
                })
            );

            return res.status(400).json({
                error: 'Uploaded file failed validation'
            });
        }

        const existing = await pool.query(
            'SELECT attachment_key FROM comments WHERE id = $1', [commentID]
        )

        if(existing.rowCount === 0){
            return res.status(404).json({
                error: 'Comment not found.'
            })
        }
        
        const result = await pool.query(
            `UPDATE comments
            SET attachment_key = $2,
                attachment_filename = $3,
                attachment_content_type = $4
            WHERE id = $1
            RETURNING *`,
            [
                commentID,
                attachmentKey,
                path.basename(filename),
                contentType
            ]
        );

        const oldKey = existing.rows[0].attachment_key

        if(oldKey && oldKey !== attachmentKey){
            await s3.send(
                new DeleteObjectCommand({
                    Bucket: bucketName,
                    Key: oldKey
                })
            );
        }

        const row = result.rows[0];

        broadcast({
            type: 'comment_updated',
            comment: row
        });

        res.json(row);
    } catch (err) {
        console.error("POST /comments/:id/attachment", err);
        res.status(500).json({error: "Could not save attachment information."});
    }
});

/*
Generates a temporary URL for downloading an attachment.
*/
app.get('/comments/:id/attachment-url', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT attachment_key,
                    attachment_filename,
                    attachment_content_type
             FROM comments
             WHERE id = $1`,
            [req.params.id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                error: 'Comment not found.'
            });
        }

        const attachment = result.rows[0];

        if (!attachment.attachment_key) {
            return res.status(404).json({
                error: 'No attachment for this comment.'
            });
        }

        const command = new GetObjectCommand({
            Bucket: bucketName,
            Key: attachment.attachment_key,
            ResponseContentDisposition:
                `attachment; filename="${path.basename(attachment.attachment_filename || 'attachment')}"`,
            ResponseContentType:
                attachment.attachment_content_type || 'application/octet-stream'
        });

        const downloadUrl = await getSignedUrl(
            s3,
            command,
            { expiresIn: 300 }
        );

        res.json({
            downloadUrl,
            filename: attachment.attachment_filename,
            contentType: attachment.attachment_content_type,
            expiresIn: 300
        });

    } catch (err) {
        console.error('GET attachment-url:', err);

        res.status(500).json({
            error: 'Could not create download URL.'
        });
    }
});

/*
Deletes comment box from database. 
*/
app.delete("/comments/:id", async (req, res) => {
    try{
        const existing = await pool.query(
            'SELECT * FROM comments WHERE id = $1', [req.params.id]
        );

        if(existing.rowCount === 0){
            return res.status(404).send('Not found');
        }

        const row = existing.rows[0];

        if(row.attachment_key) {
            await s3.send(
                new DeleteObjectCommand({
                    Bucket: bucketName,
                    Key: row.attachment_key
                })
            )
        }


        await pool.query(
            'DELETE FROM comments WHERE id = $1', [req.params.id]
        );

        broadcast({
            type: 'comment_deleted',
            comment: row
        });

        res.send('Deleted');
    } catch (err){
        console.error("DELETE /comments/:id", err);
        res.status(500).send("Server error");
    }
});

/*
Initializes 'comments' table in database if does not already exist.
*/
async function initDB() {
    await pool.query(`
        CREATE TABLE IF NOT exists comments (
            id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
            page_url TEXT NOT NULL,
            dom_path TEXT,
            selected_text TEXT,
            comment_text TEXT NOT NULL,
            pos_x INTEGER,
            pos_y INTEGER,
            author_id TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE comments
        ADD COLUMN IF NOT EXISTS attachment_key TEXT,
        ADD COLUMN IF NOT EXISTS attachment_filename TEXT,
        ADD COLUMN IF NOT EXISTS attachment_content_type TEXT;
    `);
}

initDB()
    .then(() => {
        // Starts the server
        server.listen(port, () => console.log(`Server is running on port ${port}`));
    })
    .catch(err => {
        console.error("Failed to connect to database:", err.message);
        process.exit(1);
    });
