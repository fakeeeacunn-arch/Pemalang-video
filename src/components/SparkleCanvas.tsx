import { useEffect, useRef } from 'react';

export interface BurstRequest {
  id: number;
  points: { x: number; y: number }[];
  palette?: string[];
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  color: string;
  alpha: number;
  decay: number;
}

const DEFAULT_PALETTE = ['#ffd23f', '#34d399', '#38bdf8', '#f472b6', '#ffffff'];

export function SparkleCanvas({ burst }: { burst: BurstRequest | null }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const particlesRef = useRef<Particle[]>([]);
  const rafRef = useRef<number>(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(rect.width * dpr));
      canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    };
    resize();
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('resize', resize);
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, []);

  useEffect(() => {
    if (!burst || burst.points.length === 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const palette = burst.palette || DEFAULT_PALETTE;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    burst.points.forEach((pt) => {
      for (let i = 0; i < 24; i++) {
        const angle = (Math.PI * 2 * i) / 24 + (Math.random() - 0.5) * 0.3;
        const speed = (1.6 + Math.random() * 4.2) * dpr;
        particlesRef.current.push({
          x: pt.x * dpr,
          y: pt.y * dpr,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 0.8 * dpr,
          radius: (2 + Math.random() * 3) * dpr,
          color: palette[Math.floor(Math.random() * palette.length)],
          alpha: 1,
          decay: 0.016 + Math.random() * 0.015,
        });
      }
    });

    if (rafRef.current) return;

    const tick = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const list = particlesRef.current;

      for (let i = list.length - 1; i >= 0; i--) {
        const p = list[i];
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.08;
        p.vx *= 0.985;
        p.alpha -= p.decay;

        if (p.alpha <= 0) {
          list.splice(i, 1);
          continue;
        }

        ctx.globalAlpha = p.alpha;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      if (list.length > 0) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = 0;
      }
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [burst]);

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none absolute inset-0 z-10 h-full w-full"
      aria-hidden="true"
    />
  );
}
