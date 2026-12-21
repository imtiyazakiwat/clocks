import { useEffect, useRef } from "react";

// Configuration constants for the audio analyzer
const AUDIO_CONFIG = {
  // 64 bins -> 32 bars: enough detail for a 32px-tall strip, and a fraction of
  // the canvas work of 256 bars on weak GPUs.
  FFT_SIZE: 64,
  SMOOTHING: 0.8,
  MIN_BAR_HEIGHT: 2,
  MIN_BAR_WIDTH: 2,
  BAR_SPACING: 4,
  /** Redraws per second. The bars are decorative; 30 fps looks the same. */
  FPS: 30,
  COLOR: {
    MIN_INTENSITY: 100, // Minimum gray value (darker)
    INTENSITY_RANGE: 155, // MAX_INTENSITY - MIN_INTENSITY
  },
} as const;

interface AudioVisualizerProps {
  isRecording: boolean;
  stream?: MediaStream | null;
}

// Precomputed so each frame does not build color strings per bar.
const BAR_COLORS = Array.from({ length: 256 }, (_, value) => {
  const intensity =
    Math.floor((value / 255) * AUDIO_CONFIG.COLOR.INTENSITY_RANGE) +
    AUDIO_CONFIG.COLOR.MIN_INTENSITY;
  return `rgb(${intensity}, ${intensity}, ${intensity})`;
});

/**
 * Builds a silent, speech-like signal from oscillators (used when there is no
 * real stream, e.g. system audio captured in Rust). Returns a stop function.
 */
const startFakeSignal = (audioContext: AudioContext, analyser: AnalyserNode) => {
  const frequencies = [120, 240, 350, 500, 800, 1200, 2000, 3500];
  const oscillators: OscillatorNode[] = [];
  const gains: GainNode[] = [];

  frequencies.forEach((freq, index) => {
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = index % 2 === 0 ? "sine" : "triangle";
    oscillator.frequency.setValueAtTime(freq, audioContext.currentTime);
    gain.gain.setValueAtTime(0.01, audioContext.currentTime);
    oscillator.connect(gain);
    gain.connect(analyser);
    oscillator.start();
    oscillators.push(oscillator);
    gains.push(gain);
  });

  const timer = setInterval(() => {
    gains.forEach((gain, index) => {
      const baseGain = 0.02 + Math.random() * 0.08;
      const speechPattern = Math.sin(Date.now() / (200 + index * 50)) * 0.5 + 0.5;
      const randomBurst = Math.random() > 0.7 ? Math.random() * 0.1 : 0;
      gain.gain.linearRampToValueAtTime(
        baseGain * speechPattern + randomBurst,
        audioContext.currentTime + 0.05
      );
    });
  }, 100);

  return () => {
    clearInterval(timer);
    oscillators.forEach((oscillator) => {
      try {
        oscillator.stop();
      } catch {
        // Already stopped
      }
    });
  };
};

export function AudioVisualizer({ stream, isRecording }: AudioVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // One audio graph and one draw loop per (stream, isRecording) pair. The
  // cleanup closes them, so restarts cannot leak AudioContexts or loops.
  useEffect(() => {
    if (!isRecording) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    let cancelled = false;
    let frame = 0;
    let lastDraw = 0;
    let stopFake: (() => void) | null = null;
    const audioContext = new AudioContext();
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = AUDIO_CONFIG.FFT_SIZE;
    analyser.smoothingTimeConstant = AUDIO_CONFIG.SMOOTHING;

    try {
      if (stream) {
        audioContext.createMediaStreamSource(stream).connect(analyser);
      } else {
        stopFake = startFakeSignal(audioContext, analyser);
      }
    } catch (error) {
      console.error("Error starting visualization:", error);
    }

    const frequencyData = new Uint8Array(analyser.frequencyBinCount);
    const frameInterval = 1000 / AUDIO_CONFIG.FPS;

    const drawFrame = (now: number) => {
      if (cancelled) return;
      frame = requestAnimationFrame(drawFrame);
      // Skip work while the window is hidden or between target frames.
      if (document.hidden || now - lastDraw < frameInterval) return;
      lastDraw = now;

      const dpr = window.devicePixelRatio || 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const width = canvas.width / dpr;
      const height = canvas.height / dpr;
      analyser.getByteFrequencyData(frequencyData);
      ctx.clearRect(0, 0, width, height);

      const bins = frequencyData.length;
      const barWidth = Math.max(
        AUDIO_CONFIG.MIN_BAR_WIDTH,
        width / bins - AUDIO_CONFIG.BAR_SPACING
      );
      const centerY = height / 2;
      let x = 0;
      for (let i = 0; i < bins; i++) {
        const value = frequencyData[i];
        const barHeight = Math.max(
          AUDIO_CONFIG.MIN_BAR_HEIGHT,
          (value / 255) * centerY
        );
        ctx.fillStyle = BAR_COLORS[value];
        ctx.fillRect(x, centerY - barHeight, barWidth, barHeight * 2);
        x += barWidth + AUDIO_CONFIG.BAR_SPACING;
      }
    };
    frame = requestAnimationFrame(drawFrame);

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      stopFake?.();
      audioContext.close().catch(() => {});
    };
  }, [stream, isRecording]);

  // Match the canvas to its container whenever the container resizes.
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const rect = container.getBoundingClientRect();
      // Account for the 2px total margin (1px on each side)
      const width = Math.max(0, rect.width - 2);
      const height = Math.max(0, rect.height - 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };

    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={containerRef} className="!h-[32px] !w-full pl-4 pt-2">
      <canvas ref={canvasRef} className="h-full !w-full" />
    </div>
  );
}
