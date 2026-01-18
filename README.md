# ZIP File Uploader with Peek Functionality

A secure, chunked file uploader application built with Node.js backend and React frontend. Specializes in handling very large ZIP files (>1GB) with network failure recovery, resume capabilities, and server-side ZIP inspection without full extraction.

## Features

- **Chunked Uploads**: Upload large zip files in smaller chunks to handle network interruptions and resume uploads.
- **Progress Tracking**: Real-time upload progress with speed, ETA, and percentage completion.
- **ZIP File Support**: Streaming inspection of ZIP files to list top-level entries without full extraction
- **Database Integration**: Uses MySQL to track uploads and chunks.
- **Retry Mechanism**: Automatic retry for failed chunks with exponential backoff.
- **Concurrent Uploads**: Upload multiple chunks simultaneously for faster transfers.
- **Network Failure Simulation**: Built-in 30% failure rate simulation to test upload resilience.

## File Integrity & Hashing Approach

The system ensures file integrity through SHA-256 hashing of the fully assembled file after all chunks are successfully uploaded and written. The hash is computed using Node.js crypto module with streaming reads to avoid loading the entire file into memory.

This approach guarantees that:
- Files are not corrupted during chunk assembly
- Identical files produce the same hash regardless of upload session
- The hash serves as a reliable integrity and verification mechanism

Note: For resumability and upload identification, an MD5 hash of the filename concatenated with total file size is used as the upload ID. This identifier is not used for integrity validation, which relies exclusively on the final SHA-256 hash.


## Pause / Resume Logic

Uploads can be paused by closing the browser or network disconnection. Resume functionality works by:

1. **File Identity**: Using MD5 hash of filename + file size as upload ID
2. **Handshake**: Frontend queries backend for already received chunks on file selection
3. **Selective Upload**: Only missing chunks are uploaded, skipping already received ones
4. **State Persistence**: All upload and chunk state stored in MySQL database survives server restarts

## Trade-offs Made

- **Memory Efficiency**: Streaming writes prevent loading large files into memory, at the cost of additional disk I/O per chunk.
- **Concurrency Limit**: A maximum of 3 concurrent chunk uploads balances throughput and backend stability.
- **Idempotency**: Chunk uploads are idempotent based on chunk index. Per-chunk hashing was intentionally deferred to reduce overhead, relying on final SHA-256 hashing for end-to-end integrity.
- **Cleanup Strategy**: A manual cleanup endpoint is provided for orphaned uploads; automated background cleanup was intentionally omitted to avoid additional operational complexity during evaluation.
- **Database Load**: Frequent chunk status updates enable precise resumability but increase write frequency to the database.

## Possible Future Improvements

- **Content-Defined Chunking**: Use rolling hashes for better resumability when file contents change.
- **Background Finalization Workers**: Offload finalization to background workers while preserving single-finalize guarantees per upload.
- **Compression**: Compress chunks before upload to reduce bandwidth usage.
- **Deduplication**: Store chunks separately and reference by content hash to avoid re-uploading identical data.
- **Progress Persistence**: Persist frontend upload state in localStorage for improved UX across refreshes.
- **Chunk Validation**: Add optional per-chunk hashing to detect corruption earlier in the upload pipeline.


## Prerequisites

- Node.js (v18 or higher)
- MySQL 8.0+
- npm or yarn

## Installation

### Backend Setup

1. Navigate to the backend directory:
   ```
   cd backend
   ```

2. Install dependencies:
   ```
   npm install
   ```

3. Set up MySQL database:
   - Create a database named `file_uploader`.
   - Update the database credentials in `backend/index.js` if necessary.

4. Start the backend server:
   ```
   node index.js
   ```

The backend will run on `http://localhost:3000`.

### Frontend Setup

1. Navigate to the frontend directory:
   ```
   cd frontend
   ```

2. Install dependencies:
   ```
   npm install
   ```

3. Start the development server:
   ```
   npm run dev
   ```

The frontend will run on `http://localhost:5173` (default Vite port).

## Usage

1. Open the frontend in your browser.
2. (Optional) Enable "Simulate 30% Network Failure" checkbox to test upload resilience under failure conditions.
3. Click "Choose File" to select a file to upload.
4. Click "Start Upload" to begin the chunked upload.
5. Monitor the progress, speed, ETA, and chunk status in real-time.
6. With simulation enabled, ~30% of chunks will fail and retry with exponential backoff.

## API Endpoints

### POST /upload/init
Initializes an upload session.
- Body: `{ filename, totalSize, totalChunks }`
- Response: `{ uploadId, receivedChunks }`

### POST /upload/chunk
Uploads a single chunk.
- FormData: `file`, `chunkIndex`, `uploadId`
- Response: `{ success: true }`

### POST /upload/finalize
Finalizes the upload and processes the file.
- Body: `{ uploadId }`
- Response: `{ status, sha256, files }`

### POST /upload/cleanup
Cleans up orphaned uploads.
- Response: `{ message, cleaned }`

## Database Schema

### uploads table
- id (VARCHAR)
- filename (VARCHAR)
- total_size (BIGINT)
- total_chunks (INT)
- status (ENUM: 'UPLOADING', 'PROCESSING', 'COMPLETED', 'FAILED')
- final_hash (VARCHAR)

### chunks table
- upload_id (VARCHAR)
- chunk_index (INT)
- status (ENUM: 'PENDING', 'RECEIVED', 'FAILED')
- received_at (TIMESTAMP NULL)


## Contributing

1. Fork the repository.
2. Create a feature branch (`git checkout -b feature/amazing-feature`).
3. Commit your changes (`git commit -m 'Add some amazing feature'`).
4. Push to the branch (`git push origin feature/amazing-feature`).
5. Open a Pull Request.

## Support

If you find this project helpful, please give it a ⭐️ on GitHub!
