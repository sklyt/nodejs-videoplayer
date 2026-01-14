import { workerData } from "worker_threads";
import { spawn } from "child_process";

const { shared, videoFile, width, height, fps, frameSize, frameCount, metaBytes } = workerData;
const meta = new Uint32Array(shared, 0, 16);
const framesBase = metaBytes;
let frameBuffer = Buffer.alloc(0);

const ff = spawn("ffmpeg", [
  "-i", videoFile,
  "-vf", `scale=${width}:${height}`,
  "-r", String(fps),
  "-f", "rawvideo",
  "-pix_fmt", "rgba",
  "-threads", "1",
  "pipe:1"
], { stdio: ["ignore", "pipe", "pipe"] });

let ffmpegPaused = false;
const pendingFrames = [];

ff.stdout.on("data", (chunk) => {
  frameBuffer = Buffer.concat([frameBuffer, chunk]);
  while (frameBuffer.length >= frameSize) {
    pendingFrames.push(frameBuffer.slice(0, frameSize));
    frameBuffer = frameBuffer.slice(frameSize);
    
    // Backpressure: pause ffmpeg if we have too many pending frames
    if (pendingFrames.length > 10 && !ffmpegPaused) {
      ff.stdout.pause();
      ffmpegPaused = true;
    }
  }
});

ff.stderr.on("data", () => {});
ff.on("close", () => process.exit(0));

const targetMs = 1000 / fps;
let frameNumber = 0;
const startTime = Date.now();

function tick() {
  // Calculate exactly when this frame should be written based on frame number
  const targetTime = startTime + (frameNumber * targetMs);
  const now = Date.now();
  const drift = now - targetTime;
  
  // If we're more than 2 frames behind, skip frames to catch up
  if (drift > targetMs * 2) {
    const framesToSkip = Math.floor(drift / targetMs) - 1;
    const actualSkip = Math.min(framesToSkip, pendingFrames.length);
    if (actualSkip > 0) {
      pendingFrames.splice(0, actualSkip);
      frameNumber += actualSkip;
      Atomics.add(meta, 3, actualSkip); // Track dropped frames
    }
  }
  
  // Try to write a frame to shared buffer
  const frame = pendingFrames.shift();
  if (frame) {
    const writeIdx = Atomics.load(meta, 0);
    const nextWrite = (writeIdx + 1) % frameCount;
    const readIdx = Atomics.load(meta, 1);
    
    // If buffer is full, skip reader ahead (overwrite oldest frame)
    if (nextWrite === readIdx) {
      Atomics.store(meta, 1, (readIdx + 1) % frameCount);
      Atomics.add(meta, 3, 1);
    }
    
    const slotOffset = framesBase + writeIdx * frameSize;
    const target = new Uint8Array(shared, slotOffset, frameSize);
    target.set(frame);
    Atomics.store(meta, 0, nextWrite);
    Atomics.add(meta, 2, 1);
    
    frameNumber++;
  }
  
  // Resume ffmpeg if we've consumed enough frames
  if (pendingFrames.length < 5 && ffmpegPaused) {
    ff.stdout.resume();
    ffmpegPaused = false;
  }
  
  // Schedule next tick precisely
  const nextFrameTime = startTime + (frameNumber * targetMs);
  const delay = Math.max(0, nextFrameTime - Date.now());
  setTimeout(tick, delay);
}

// Start playback
tick();