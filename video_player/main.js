import path from "path";
import { fileURLToPath } from "url";
import { Worker } from "worker_threads";
import {Renderer, normalizeRGBA, PixelBuffer } from "tessera.js";


const [renderer, ops] = Renderer.create("Shared Video Player", 800, 600);

renderer.targetFPS = 30;

const width = 800, height = 600, fps = 30;
const bytesPerPixel = 4;
const frameSize = width * height * bytesPerPixel;
const FRAME_COUNT = 60;
const META_BYTES = 64;
const SHARED_BYTES = META_BYTES + FRAME_COUNT * frameSize;

const shared = new SharedArrayBuffer(SHARED_BYTES);
const meta = new Uint32Array(shared, 0, 16);
const framesBase = META_BYTES;

meta[0] = 0; // writeIdx (next free slot)
meta[1] = 0; // readIdx
meta[2] = 0; // frames written
meta[3] = 0; // frames dropped
// https://download.blender.org/peach/bigbuckbunny_movies/

const workerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "decoder.js");
if(!process.argv[2]){
  throw new Error("video path not provided")
}
const videoFile = process.argv[2]

const w = new Worker(workerPath, {
  workerData: { shared, videoFile, width, height, fps, frameSize, frameCount: FRAME_COUNT, metaBytes: META_BYTES }
});

const canvas = new PixelBuffer(renderer, width, height);
canvas.clear(0, 0, 0, 255);

let lastFrameRead = 0;

renderer.onRender(() => {

  canvas.draw(0, 0);
  const framesWritten = Atomics.load(meta, 2);
  const framesDropped = Atomics.load(meta, 3);
  renderer.drawText(`FPS: ${renderer.FPS} | Frames: ${lastFrameRead} | Dropped: ${framesDropped}`,
    { x: 20, y: 20 }, 20, normalizeRGBA({ r: 255, g: 255, b: 255, a: 255 }));
});

function loop() {
  renderer.input.GetInput();
  // always update and draw before buffer swap
  const writeIdx = Atomics.load(meta, 0);
  let readIdx = Atomics.load(meta, 1);

  // calculate how many frames are available
  let available = writeIdx >= readIdx
    ? writeIdx - readIdx
    : FRAME_COUNT - readIdx + writeIdx;

  // if we have multiple frames buffered, skip to the latest to stay in sync
  if (available > 2) {
    const skip = available - 1;
    readIdx = (readIdx + skip) % FRAME_COUNT;
    Atomics.store(meta, 1, readIdx);
    available = 1;
  }

  if (available > 0) {
    const slotOffset = framesBase + readIdx * frameSize;
    const src = new Uint8Array(shared, slotOffset, frameSize);
    if (canvas.data.set) canvas.data.set(src);
    else Buffer.from(shared).copy(canvas.data, 0, slotOffset, slotOffset + frameSize);

    canvas.markRegion(0, 0, canvas.width, canvas.height)

    readIdx = (readIdx + 1) % FRAME_COUNT;
    Atomics.store(meta, 1, readIdx);
    lastFrameRead++;
    canvas.upload(); // mark for swap
  }



  if (renderer.step()) setImmediate(loop); // buffer swap
  else {
    w.terminate();
    renderer.shutdown();
    process.exit(0);
  }
}

process.on("SIGINT", () => { w.terminate(); renderer.shutdown(); process.exit(0); });

loop();