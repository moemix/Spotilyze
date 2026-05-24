import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type Tool = 'pen' | 'eraser';

type Point = {
  x: number;
  y: number;
};

type Landmark = { x: number; y: number; z: number };

type Results = {
  multiHandLandmarks?: Landmark[][];
};

type HandsInstance = {
  setOptions: (options: Record<string, unknown>) => void;
  onResults: (callback: (results: Results) => void) => void;
  send: (input: { image: HTMLVideoElement }) => Promise<void>;
  close: () => void;
};

declare global {
  interface Window {
    Hands: new (config: { locateFile: (file: string) => string }) => HandsInstance;
  }
}

const COLORS = ['#ffffff', '#22c55e', '#38bdf8', '#f97316', '#f43f5e', '#a78bfa'];

const loadScript = (src: string) =>
  new Promise<void>((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) {
      resolve();
      return;
    }

    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed loading script ${src}`));
    document.head.appendChild(script);
  });

const isFingerExtended = (tipY: number, pipY: number) => tipY < pipY;

const App = () => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const drawCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const handsRef = useRef<HandsInstance | null>(null);
  const frameRef = useRef<number>();
  const previousPointRef = useRef<Point | null>(null);
  const clearGestureStartRef = useRef<number | null>(null);

  const [tool, setTool] = useState<Tool>('pen');
  const [brushSize, setBrushSize] = useState(6);
  const [color, setColor] = useState(COLORS[1]);
  const [status, setStatus] = useState('Initializing camera and hand model...');
  const [isReady, setIsReady] = useState(false);

  const clearCanvas = useCallback(() => {
    const canvas = drawCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }, []);

  const resizeCanvases = useCallback(() => {
    const video = videoRef.current;
    const drawCanvas = drawCanvasRef.current;
    const previewCanvas = previewCanvasRef.current;
    if (!video || !drawCanvas || !previewCanvas) return;

    const width = video.videoWidth || 960;
    const height = video.videoHeight || 540;

    drawCanvas.width = width;
    drawCanvas.height = height;
    previewCanvas.width = width;
    previewCanvas.height = height;
  }, []);

  const drawLine = useCallback(
    (from: Point, to: Point, activeTool: Tool) => {
      const canvas = drawCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = brushSize;
      if (activeTool === 'eraser') {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.strokeStyle = 'rgba(0,0,0,1)';
      } else {
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = color;
      }

      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
    },
    [brushSize, color]
  );

  const handleResults = useCallback(
    (results: Results) => {
      const previewCanvas = previewCanvasRef.current;
      if (!previewCanvas) return;
      const previewCtx = previewCanvas.getContext('2d');
      if (!previewCtx) return;

      previewCtx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);

      const landmarks = results.multiHandLandmarks?.[0];
      if (!landmarks) {
        previousPointRef.current = null;
        setStatus('Show your hand to start drawing.');
        return;
      }

      const indexTip = landmarks[8];
      const thumbTip = landmarks[4];
      const middleTip = landmarks[12];
      const ringTip = landmarks[16];
      const pinkyTip = landmarks[20];

      const indexExtended = isFingerExtended(indexTip.y, landmarks[6].y);
      const middleExtended = isFingerExtended(middleTip.y, landmarks[10].y);
      const ringExtended = isFingerExtended(ringTip.y, landmarks[14].y);
      const pinkyExtended = isFingerExtended(pinkyTip.y, landmarks[18].y);
      const thumbExtended = thumbTip.x < landmarks[3].x;

      const extendedCount = [indexExtended, middleExtended, ringExtended, pinkyExtended, thumbExtended].filter(
        Boolean
      ).length;

      const point = {
        x: (1 - indexTip.x) * previewCanvas.width,
        y: indexTip.y * previewCanvas.height
      };

      previewCtx.fillStyle = 'rgba(56, 189, 248, 0.95)';
      previewCtx.beginPath();
      previewCtx.arc(point.x, point.y, 8, 0, Math.PI * 2);
      previewCtx.fill();

      const now = performance.now();

      if (extendedCount === 0) {
        setTool('eraser');
        setStatus('Gesture detected: closed fist → eraser');
      } else if (indexExtended && !middleExtended && !ringExtended && !pinkyExtended) {
        setTool('pen');
        setStatus('Gesture detected: index finger → drawing');
      } else if (extendedCount >= 4) {
        setStatus('Gesture detected: open hand → pause');
      }

      if (indexExtended && middleExtended && !ringExtended && !pinkyExtended) {
        if (!clearGestureStartRef.current) {
          clearGestureStartRef.current = now;
        }

        const heldFor = now - clearGestureStartRef.current;
        setStatus(`Hold peace sign to clear (${Math.max(0, 1000 - heldFor).toFixed(0)}ms)`);

        if (heldFor > 1000) {
          clearCanvas();
          clearGestureStartRef.current = null;
          setStatus('Canvas cleared!');
        }
      } else {
        clearGestureStartRef.current = null;
      }

      if (indexExtended && !middleExtended) {
        if (previousPointRef.current) {
          drawLine(previousPointRef.current, point, tool);
        }
        previousPointRef.current = point;
      } else {
        previousPointRef.current = null;
      }
    },
    [clearCanvas, drawLine, tool]
  );

  useEffect(() => {
    let stream: MediaStream | null = null;
    let active = true;

    const runDetection = async () => {
      const video = videoRef.current;
      const hands = handsRef.current;
      if (!active || !video || !hands) return;

      if (video.readyState >= 2) {
        await hands.send({ image: video });
      }

      frameRef.current = requestAnimationFrame(runDetection);
    };

    const start = async () => {
      try {
        await loadScript('https://cdn.jsdelivr.net/npm/@mediapipe/hands/hands.js');
        if (!window.Hands) throw new Error('MediaPipe Hands was not loaded');

        const hands = new window.Hands({
          locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`
        });

        hands.setOptions({
          maxNumHands: 1,
          modelComplexity: 1,
          minDetectionConfidence: 0.6,
          minTrackingConfidence: 0.6
        });
        hands.onResults(handleResults);
        handsRef.current = hands;

        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 960 },
            height: { ideal: 540 },
            facingMode: 'user'
          },
          audio: false
        });

        if (!videoRef.current) return;
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        resizeCanvases();

        setIsReady(true);
        setStatus('Ready! Keep only index finger up to draw.');
        frameRef.current = requestAnimationFrame(runDetection);
      } catch (error) {
        setStatus(`Unable to start: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    };

    start();

    return () => {
      active = false;
      if (frameRef.current) cancelAnimationFrame(frameRef.current);
      handsRef.current?.close();
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [handleResults, resizeCanvases]);

  const toolHint = useMemo(() => (tool === 'pen' ? 'Drawing mode' : 'Eraser mode'), [tool]);

  return (
    <main className="app-shell">
      <section className="panel">
        <h1>AirSketch</h1>
        <p>HTML5 hand-tracking drawing app with camera-based finger painting.</p>

        <div className="controls">
          <label>
            Brush size: {brushSize}px
            <input
              type="range"
              min={2}
              max={30}
              value={brushSize}
              onChange={(event) => setBrushSize(Number(event.target.value))}
            />
          </label>

          <div>
            <span>Color palette</span>
            <div className="swatches">
              {COLORS.map((swatch) => (
                <button
                  key={swatch}
                  className={`swatch ${swatch === color ? 'active' : ''}`}
                  style={{ background: swatch }}
                  onClick={() => {
                    setColor(swatch);
                    setTool('pen');
                  }}
                  aria-label={`Set color ${swatch}`}
                />
              ))}
            </div>
          </div>

          <div className="inline-buttons">
            <button onClick={() => setTool('pen')}>Pen</button>
            <button onClick={() => setTool('eraser')}>Eraser</button>
            <button onClick={clearCanvas}>Clear</button>
          </div>
        </div>

        <ul>
          <li>👆 Index finger: draw / erase.</li>
          <li>✊ Fist: auto-switch to eraser.</li>
          <li>🖐 Open hand: pause drawing.</li>
          <li>✌ Hold peace sign for 1 second: clear canvas.</li>
        </ul>

        <p className="status">
          <strong>{isReady ? toolHint : 'Starting...'}</strong> {status}
        </p>
      </section>

      <section className="stage" aria-live="polite">
        <video ref={videoRef} muted playsInline />
        <canvas ref={drawCanvasRef} className="draw-layer" />
        <canvas ref={previewCanvasRef} className="preview-layer" />
      </section>
    </main>
  );
};

export default App;
