const express = require("express");
const multer = require("multer");
const cors = require("cors");
const fs = require("fs"); //file-system module
const path = require("path");
const crypto = require("crypto");
const mysql = require("mysql2/promise");

const db = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "root123",
  database: process.env.DB_NAME || "file_uploader",
  waitForConnections: true,
  connectionLimit: 10,
});

const app = express();
app.use(cors());
app.use(express.json());

// Health check route
app.get('/', (req, res) => {
  res.status(200).json({ status: 'Backend is running' });
});

const CHUNK_SIZE = 5 * 1024 * 1024;

if (!fs.existsSync("temp")) fs.mkdirSync("temp");
if (!fs.existsSync("uploads")) fs.mkdirSync("uploads");

const upload = multer({ dest: "temp/" });

(async () => {
  try {
    await db.query("SELECT 1");
    console.log("✅ MySQL connected");

    // Create tables if not exist
    await db.query(`CREATE TABLE IF NOT EXISTS uploads (
      id VARCHAR(255) PRIMARY KEY,
      filename VARCHAR(255) NOT NULL,
      total_size BIGINT NOT NULL,
      total_chunks INT NOT NULL,
      status ENUM('UPLOADING', 'PROCESSING', 'COMPLETED', 'FAILED') DEFAULT 'UPLOADING',
      final_hash VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);

    await db.query(`CREATE TABLE IF NOT EXISTS chunks (
      id INT AUTO_INCREMENT PRIMARY KEY,
      upload_id VARCHAR(255) NOT NULL,
      chunk_index INT NOT NULL,
      status ENUM('PENDING', 'RECEIVED', 'FAILED') DEFAULT 'PENDING',
      received_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (upload_id) REFERENCES uploads(id) ON DELETE CASCADE,
      UNIQUE KEY unique_upload_chunk (upload_id, chunk_index)
    )`);

    console.log("✅ Tables ensured");

    // Start the server only after DB setup is complete
    app.listen(3000, () => {
      console.log("Backend running at http://localhost:3000");
    });
  } catch (err) {
    console.error("❌ Database setup failed", err);
    process.exit(1); // Exit if DB setup fails
  }
})();

/* ---------------- INIT HANDSHAKE ---------------- */
app.post("/upload/init", async (req, res) => {
  try {
    const { filename, totalSize, totalChunks } = req.body;

    if (!filename || !totalSize || !totalChunks) {
      return res.status(400).json({ error: "Missing fields" });
    }

    if (!filename.toLowerCase().endsWith(".zip")) {
      return res.status(400).json({ error: "Only ZIP files are allowed" });
    }

    const uploadId = crypto
      .createHash("md5")
      .update(filename + totalSize)
      .digest("hex");

    await db.query(
      `INSERT IGNORE INTO uploads
       (id, filename, total_size, total_chunks, status)
       VALUES (?, ?, ?, ?, 'UPLOADING')`,
      [uploadId, filename, totalSize, totalChunks]
    );

    const targetFile = path.join("uploads", filename);

    // Ensure file exists (sparse file)
    if (!fs.existsSync(targetFile)) {
      fs.closeSync(fs.openSync(targetFile, "w"));
      // Pre-allocate file size for Windows compatibility
      fs.truncateSync(targetFile, totalSize);
    }

    for (let i = 0; i < totalChunks; i++) {
      await db.query(
        `INSERT IGNORE INTO chunks (upload_id, chunk_index, status)
         VALUES (?, ?, 'PENDING')`,
        [uploadId, i]
      );
    }

    const [rows] = await db.query(
      `SELECT chunk_index FROM chunks
       WHERE upload_id = ? AND status = 'RECEIVED'`,
      [uploadId]
    );

    return res.json({
      uploadId,
      receivedChunks: rows.map(r => r.chunk_index),
    });

  } catch (err) {
    console.error("INIT ERROR:", err);
    return res.status(500).json({
      error: "Init failed on backend",
      details: err.message,
    });
  }
});



/* ---------------- CHUNK UPLOAD ---------------- */

app.post("/upload/chunk", upload.single("file"), async (req, res) => {
  const { chunkIndex, uploadId } = req.body;
  const index = Number(chunkIndex);
  const tempPath = req.file.path;

  try {
    // idempotency check
    const [exists] = await db.query(
      `SELECT 1 FROM chunks WHERE upload_id = ? AND chunk_index = ? AND status = 'RECEIVED'`,
      [uploadId, index]
    );

    if (exists.length > 0) {
      fs.unlinkSync(tempPath); // clean up temp file
      return res.json({ success: true });
    }

    // get filename from uploads table
    const [[uploadRow]] = await db.query(
      `SELECT filename FROM uploads WHERE id = ?`,
      [uploadId]
    );

    if (!uploadRow) {
      fs.unlinkSync(tempPath); // clean up temp file
      return res.status(400).json({ error: "Invalid uploadId" });
    }

    const targetFile = path.join("uploads", uploadRow.filename);

    const start = index * CHUNK_SIZE;

    const readStream = fs.createReadStream(tempPath);
    const writeStream = fs.createWriteStream(targetFile, {
      flags: "r+",
      start,
    });

    readStream.pipe(writeStream);

    writeStream.on("close", async () => {
      fs.unlinkSync(tempPath);

      await db.query(
        `INSERT INTO chunks (upload_id, chunk_index, status)
         VALUES (?, ?, 'RECEIVED')
         ON DUPLICATE KEY UPDATE status = 'RECEIVED'`,
        [uploadId, index]
      );

      console.log(`Merged chunk ${index}`);
      res.json({ success: true });
    });

    writeStream.on("error", async (err) => {
      fs.unlinkSync(tempPath); // clean up temp file on error
      console.error(`Write error for chunk ${index}:`, err);
      await db.query(
        `INSERT INTO chunks (upload_id, chunk_index, status)
         VALUES (?, ?, 'FAILED')`,
        [uploadId, index]
      );
      res.status(500).json({ error: "Write failed" });
    });
  } catch (err) {
    fs.unlinkSync(tempPath); // clean up temp file on any error
    console.error(`Unexpected error for chunk ${index}:`, err);
    res.status(500).json({ error: "Internal server error" });
  }
});


const unzipper = require("unzipper");

app.post("/upload/finalize", async (req, res) => {
  const { uploadId } = req.body;

  // Atomically check and update status to prevent race conditions
  const [updateResult] = await db.query(
    `UPDATE uploads SET status='PROCESSING' WHERE id=? AND status='UPLOADING'`,
    [uploadId]
  );

  if (updateResult.affectedRows === 0) {
    // Either upload doesn't exist or already finalized
    const [[upload]] = await db.query(
      `SELECT status FROM uploads WHERE id = ?`,
      [uploadId]
    );

    if (!upload) {
      return res.status(400).json({ error: "Invalid uploadId" });
    }

    return res.status(400).json({ error: "Upload already finalized" });
  }

  // Now get the upload data after successful status update
  const [[upload]] = await db.query(
    `SELECT * FROM uploads WHERE id = ?`,
    [uploadId]
  );

  const [[countRow]] = await db.query(
    `SELECT COUNT(*) AS count FROM chunks
     WHERE upload_id = ? AND status = 'RECEIVED'`,
    [uploadId]
  );

  console.log(`Finalize: uploadId=${uploadId}, received=${countRow.count}, total=${upload.total_chunks}`);

  if (countRow.count !== upload.total_chunks) {
    // Set to 'FAILED' on incomplete upload and clean up partial file
    await db.query(
      `UPDATE uploads SET status='FAILED' WHERE id=?`,
      [uploadId]
    );
    const filePath = path.join("uploads", upload.filename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    return res.status(400).json({
      error: "Upload incomplete",
      received: countRow.count,
      total: upload.total_chunks,
    });
  }

  const filePath = path.join("uploads", upload.filename);

  const hash = crypto.createHash("sha256");
  const fileStream = fs.createReadStream(filePath);

  fileStream.on("data", (data) => hash.update(data));

  fileStream.on("end", async () => {
    const finalHash = hash.digest("hex");

    const isZip = upload.filename.toLowerCase().endsWith(".zip");

    if (!isZip) {
      await db.query(
        `UPDATE uploads
         SET status='COMPLETED', final_hash=?
         WHERE id=?`,
        [finalHash, uploadId]
      );

      return res.json({
        status: "COMPLETED",
        sha256: finalHash,
        files: [],
      });
    }

    console.log(`Starting unzip for file: ${filePath}`);
    const files = [];
    const unzipStream = fs.createReadStream(filePath)
      .pipe(unzipper.Parse())
      .on("entry", (entry) => {
        console.log(`Entry: path=${entry.path}, size=${entry.size}, compressedSize=${entry.compressedSize}, type=${entry.type}`);
        files.push({
          path: entry.path || 'unknown',
          size: entry.size || 0,
          compressedSize: entry.compressedSize || 0,
          isDirectory: entry.type === 'Directory'
        });
        entry.autodrain();
      })
      .on("close", async () => {
        console.log(`Unzip complete, found ${files.length} files`);
        await db.query(
          `UPDATE uploads
           SET status='COMPLETED', final_hash=?
           WHERE id=?`,
          [finalHash, uploadId]
        );

        res.json({
          status: "COMPLETED",
          sha256: finalHash,
          files: files,
        });
      })
      .on("error", (err) => {
        console.error("Unzip error during finalize:", err);
        res.status(500).json({ error: "Failed to process ZIP file" });
      });
  });

  fileStream.on("error", async () => {
    // Set to 'FAILED' on hashing error
    await db.query(
      `UPDATE uploads SET status='FAILED' WHERE id=?`,
      [uploadId]
    );
    res.status(500).json({ error: "Hashing failed" });
  });
});


/* ---------------- PEEK INSIDE ZIP ---------------- */
app.post("/upload/peek", async (req, res) => {
  const { uploadId } = req.body;

  // Check if upload exists and is complete
  const [[upload]] = await db.query(
    `SELECT * FROM uploads WHERE id = ?`,
    [uploadId]
  );

  if (!upload) {
    return res.status(400).json({ error: "Invalid uploadId" });
  }

  if (upload.status !== 'COMPLETED') {
  return res.status(400).json({
    error: "Upload not finalized yet. Please finalize before peeking."
  });
}



  // Check if all chunks are received
  const [[countRow]] = await db.query(
    `SELECT COUNT(*) AS count FROM chunks
     WHERE upload_id = ? AND status = 'RECEIVED'`,
    [uploadId]
  );

  if (countRow.count !== upload.total_chunks) {
    return res.status(400).json({
      error: "Upload incomplete",
      received: countRow.count,
      total: upload.total_chunks,
    });
  }

  const filePath = path.join("uploads", upload.filename);

  if (!fs.existsSync(filePath)) {
    return res.status(400).json({ error: "File not found" });
  }

  const files = [];
  fs.createReadStream(filePath)
    .pipe(unzipper.Parse())
    .on("entry", (entry) => {
      console.log(`Peek Entry: path=${entry.path}, size=${entry.size}, compressedSize=${entry.compressedSize}, type=${entry.type}`);
      // Filter to top-level filenames only (no nested paths)
      if (!entry.path.includes('/')) {
        files.push({
          path: entry.path || 'unknown',
          size: entry.size || 0,
          compressedSize: entry.compressedSize || 0,
          isDirectory: entry.type === 'Directory'
        });
      }
      entry.autodrain();
    })
    .on("close", () => {
      res.json({
        files: files,
      });
    })
    .on("error", (err) => {
      console.error("Peek error:", err);
      res.status(500).json({ error: "Failed to peek inside ZIP" });
    });
});


/* ---------------- CLEANUP ORPHANED UPLOADS ---------------- */
app.post("/upload/cleanup", async (req, res) => {
  try {
    // Find orphaned uploads: status='UPLOADING' with no chunks received in the last 1 hour
    const [orphanedUploads] = await db.query(`
      SELECT u.id, u.filename
      FROM uploads u
      LEFT JOIN chunks c ON u.id = c.upload_id
      WHERE u.status = 'UPLOADING'
      GROUP BY u.id, u.filename
      HAVING MAX(c.received_at) IS NULL OR MAX(c.received_at) < DATE_SUB(NOW(), INTERVAL 1 HOUR)
    `);

    let cleanedCount = 0;

    for (const upload of orphanedUploads) {
      const { id: uploadId, filename } = upload;

      // Start transaction
      await db.query("START TRANSACTION");

      try {
        // Delete chunks
        await db.query("DELETE FROM chunks WHERE upload_id = ?", [uploadId]);

        // Delete upload record
        await db.query("DELETE FROM uploads WHERE id = ?", [uploadId]);

        // Delete file if exists
        const filePath = path.join("uploads", filename);
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }

        await db.query("COMMIT");
        cleanedCount++;
      } catch (err) {
        await db.query("ROLLBACK");
        console.error(`Failed to cleanup upload ${uploadId}:`, err);
      }
    }

    res.json({
      message: `Cleaned up ${cleanedCount} orphaned uploads`,
      cleaned: cleanedCount,
    });
  } catch (err) {
    console.error("Cleanup error:", err);
    res.status(500).json({ error: "Cleanup failed" });
  }
});
