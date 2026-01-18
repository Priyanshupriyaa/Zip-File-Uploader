import { useState, useEffect } from "react";
import "./App.css";

const CHUNK_SIZE = 5 * 1024 * 1024; // 5MB
const API_URL = "http://localhost:3000";
console.log("USING API_URL =", API_URL);


function App() {
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  const [uploadId, setUploadId] = useState(null);
  const [file, setFile] = useState(null);
  const [fileSize, setFileSize] = useState(0);
  const [chunks, setChunks] = useState([]);
  const [uploadedBytes, setUploadedBytes] = useState(0);
  const [startTime, setStartTime] = useState(null);
  const [zipContents, setZipContents] = useState([]);
  const [errorMessage, setErrorMessage] = useState("");
  const [simulateFailure, setSimulateFailure] = useState(false);

  // Load from localStorage on mount
  useEffect(() => {
    const savedUploadId = localStorage.getItem('uploadId');
    const savedFileName = localStorage.getItem('fileName');
    const savedFileSize = localStorage.getItem('fileSize');
    const savedChunks = localStorage.getItem('chunks');
    const savedUploadedBytes = localStorage.getItem('uploadedBytes');
    const savedStartTime = localStorage.getItem('startTime');

    if (savedUploadId && savedFileName && savedFileSize && savedChunks) {
      setUploadId(savedUploadId);
      setFileSize(parseInt(savedFileSize));
      setChunks(JSON.parse(savedChunks));
      setUploadedBytes(parseInt(savedUploadedBytes) || 0);
      setStartTime(parseInt(savedStartTime) || null);
      setErrorMessage(`Resumed upload for ${savedFileName} (${(parseInt(savedFileSize) / 1024 / 1024).toFixed(2)} MB)`);
    }
  }, []);

  // Save to localStorage whenever state changes
  useEffect(() => {
    if (uploadId && fileSize > 0 && chunks.length > 0) {
      localStorage.setItem('uploadId', uploadId);
      localStorage.setItem('fileName', file?.name || localStorage.getItem('fileName'));
      localStorage.setItem('fileSize', fileSize.toString());
      localStorage.setItem('chunks', JSON.stringify(chunks));
      localStorage.setItem('uploadedBytes', uploadedBytes.toString());
      localStorage.setItem('startTime', startTime ? startTime.toString() : '');
    }
  }, [uploadId, file, fileSize, chunks, uploadedBytes, startTime]);

  // Handle network reconnect
  useEffect(() => {
    const handleOnline = () => {
      if (uploadId && chunks.some(c => c.status === 'ERROR')) {
        startUpload();
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [uploadId, chunks]);

  /* =======================
     METRICS
  ======================= */
  const elapsedSeconds = startTime ? (Date.now() - startTime) / 1000 : 0;
  const speedMBps =
    elapsedSeconds > 0 ? uploadedBytes / 1024 / 1024 / elapsedSeconds : 0;
  const remainingBytes = fileSize
    ? Math.max(0, fileSize - uploadedBytes)
    : 0;
  const etaSeconds =
    remainingBytes > 0 && speedMBps > 0
      ? (remainingBytes / 1024 / 1024 / speedMBps).toFixed(1)
      : "--";

  /* =======================
     CHUNK UPLOAD
  ======================= */
  const uploadChunk = async (chunk) => {
    const formData = new FormData();
    formData.append("file", chunk.blob);
    formData.append("chunkIndex", chunk.index);
    formData.append("uploadId", uploadId);

    const res = await fetch(`${API_URL}/upload/chunk`, {
      method: "POST",
      body: formData,
    });

    // Simulate failure rate if enabled
    if (simulateFailure && Math.random() < 0.3) {
      throw new Error(`Simulated failure for chunk ${chunk.index}`);
    }

    if (!res.ok) {
      throw new Error(`Chunk ${chunk.index} failed`);
    }

    setUploadedBytes((prev) => prev + chunk.size);
  };

  const uploadChunkWithRetry = async (chunk, retries = 3) => {
    let attempt = 0;
    while (attempt < retries) {
      try {
        await uploadChunk(chunk);
        // Reset retry count on success
        setChunks((prev) =>
          prev.map((c) =>
            c.index === chunk.index ? { ...c, retryCount: 0 } : c
          )
        );
        return;
      } catch {
        attempt++;
        setChunks((prev) =>
          prev.map((c) =>
            c.index === chunk.index ? { ...c, retryCount: attempt } : c
          )
        );
        if (attempt >= retries) {
          throw new Error(`Chunk ${chunk.index} failed after ${retries} retries`);
        }
        const delay = Math.pow(2, attempt - 1) * 1000; // Exponential backoff starting from 1s
        await sleep(delay);
      }
    }
  };

  /* =======================
     START UPLOAD
  ======================= */
  const MAX_CONCURRENT = 3;

  const startUpload = async () => {
    if (!file || !uploadId) return;
    if (!startTime) setStartTime(Date.now());

    const pending = chunks.filter((c) => c.status !== "SUCCESS");
    let inFlight = 0;
    let index = 0;

    const launchNext = () => {
      if (index >= pending.length && inFlight === 0) {
        finalizeUpload();
        return;
      }

      while (inFlight < MAX_CONCURRENT && index < pending.length) {
        const chunk = pending[index++];
        inFlight++;

        setChunks((prev) =>
          prev.map((c) =>
            c.index === chunk.index ? { ...c, status: "UPLOADING" } : c
          )
        );

        uploadChunkWithRetry(chunk)
          .then(() =>
            setChunks((prev) =>
              prev.map((c) =>
                c.index === chunk.index
                  ? { ...c, status: "SUCCESS" }
                  : c
              )
            )
          )
          .catch(() =>
            setChunks((prev) =>
              prev.map((c) =>
                c.index === chunk.index ? { ...c, status: "ERROR" } : c
              )
            )
          )
          .finally(() => {
            inFlight--;
            launchNext();
          });
      }
    };

    launchNext();
  };

  /* =======================
     FINALIZE
  ======================= */
  const finalizeUpload = async () => {
    try {
      const res = await fetch(`${API_URL}/upload/finalize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      setZipContents(data.files || []);
      setUploadedBytes(fileSize); // Ensure progress shows 100%
      // Clear localStorage on successful finalize
      localStorage.removeItem('uploadId');
      localStorage.removeItem('fileName');
      localStorage.removeItem('fileSize');
      localStorage.removeItem('chunks');
      localStorage.removeItem('uploadedBytes');
      localStorage.removeItem('startTime');
    } catch {
      setErrorMessage("Finalize failed. Check backend.");
    }
  };

  /* =======================
     FILE SELECT
  ======================= */
  const handleFileChange = async (e) => {
    const selected = e.target.files[0];
    if (!selected) return;

    if (!selected.name.endsWith(".zip")) {
      setErrorMessage("Only ZIP files allowed");
      return;
    }

    // Check if this is a resume of an existing upload
    const savedFileName = localStorage.getItem('fileName');
    const savedFileSize = localStorage.getItem('fileSize');
    const isResume = savedFileName === selected.name && parseInt(savedFileSize) === selected.size && uploadId;

    if (isResume) {
      // Resume existing upload
      setFile(selected);
      setFileSize(selected.size);
      setErrorMessage(""); // Clear the resume message
      // Chunks and uploadId are already loaded from localStorage
      return;
    }

    // Start new upload
    setErrorMessage("");
    setFile(selected);
    setFileSize(selected.size);
    setUploadedBytes(0);
    setZipContents([]);
    setUploadId(null);
    setStartTime(null);

    const totalChunks = Math.ceil(selected.size / CHUNK_SIZE);
    const chunkArr = [];

    for (let i = 0; i < totalChunks; i++) {
      const start = i * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, selected.size);
      const blob = selected.slice(start, end);
      chunkArr.push({
        index: i,
        blob,
        size: blob.size,
        status: "PENDING",
        retryCount: 0,
      });
    }

    const initUpload = async (retries = 5) => {
      for (let attempt = 1; attempt <= retries; attempt++) {
        try {
          const res = await fetch(`${API_URL}/upload/init`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              filename: selected.name,
              totalSize: selected.size,
              totalChunks,
            }),
          });

          const data = await res.json();
          if (!res.ok) throw new Error(data.error);

          setUploadId(data.uploadId);
          const updatedChunks = chunkArr.map((c) => ({
            ...c,
            status: data.receivedChunks.includes(c.index)
              ? "SUCCESS"
              : "PENDING",
          }));

          setChunks(updatedChunks);
          return; // Success, exit the loop
        } catch (error) {
          console.error(`Init attempt ${attempt} failed:`, error);
          if (attempt === retries) {
            setErrorMessage("Init failed. Backend not running?");
          } else {
            await sleep(2000); // Wait 2 seconds before retry
          }
        }
      }
    };

    await initUpload();
  };

  /* =======================
     UI
  ======================= */
  const percent = file
    ? ((uploadedBytes / file.size) * 100).toFixed(1)
    : 0;

  return (
    <div className="app-container">
      <h1>Smart File Uploader</h1>

      <div className="controls">
        <button
          onClick={() => setSimulateFailure(!simulateFailure)}
          style={{
            background: simulateFailure ? '#dc3545' : '#28a745',
            color: 'white',
            border: 'none',
            padding: '10px 20px',
            borderRadius: '5px',
            cursor: 'pointer',
            marginRight: '10px'
          }}
        >
          {simulateFailure ? 'Disable' : 'Enable'} 30% Network Failure Simulation
        </button>
        {simulateFailure && <span style={{ color: '#dc3545', fontWeight: 'bold' }}>Simulation Enabled</span>}
      </div>

      <input type="file" accept=".zip" onChange={handleFileChange} />
      {errorMessage && <p className="error">{errorMessage}</p>}

      {fileSize > 0 && (
        <>
          <div className="file-info">
            <strong>{file?.name || localStorage.getItem('fileName')}</strong> ({(fileSize / 1024 / 1024).toFixed(2)} MB)
          </div>

          {/* Progress bar */}
          <div className="progress-wrapper">
            <div className="progress" style={{ width: `${percent}%` }} />
          </div>

          {/* Stats */}
          <div className="stats">
            <div className="stat-item">
              <div className="stat-value">{speedMBps.toFixed(2)} MB/s</div>
              <div className="stat-label">Speed</div>
            </div>
            <div className="stat-item">
              <div className="stat-value">{etaSeconds}s</div>
              <div className="stat-label">ETA</div>
            </div>
            <div className="stat-item">
              <div className="stat-value">{percent}%</div>
              <div className="stat-label">Progress</div>
            </div>
          </div>

          <button
            onClick={startUpload}
            disabled={!uploadId || chunks.some(c => c.status === "UPLOADING")}
          >
            {chunks.some(c => c.status === "UPLOADING")
              ? "Uploading..."
              : "Start Upload"}
          </button>
        </>
      )}

      {/* Chunk Grid */}
      {chunks.length > 0 && (
        <div className="chunk-grid">
          {chunks.map((c) => (
            <div
              key={c.index}
              className={`chunk chunk-${c.status.toLowerCase()}`}
              title={`Chunk ${c.index} - ${c.status}${c.retryCount > 0 ? ` (Retries: ${c.retryCount})` : ''}`}
            >
              {c.index}
            </div>
          ))}
        </div>
      )}

      {/* ZIP CONTENTS */}
      {zipContents.length > 0 && (
        <div className="zip-contents">
          <h3>ZIP Contents</h3>
          <ul className="zip-list">
            {zipContents.map((f, i) => (
              <li key={i} data-type={f.isDirectory ? 'directory' : 'file'}>
                {f.path}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export default App;
