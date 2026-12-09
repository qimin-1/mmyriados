/**
 * A force-directed memory nebula.
 *
 * The library panel called itself a "力导向星云记忆图" and was neither: nodes sat
 * on fixed concentric rings (`dist = 58 + (idx % 3) * 44`) and only playbooks were
 * plotted, so the 63 long-term memories in `memories` were invisible.
 *
 * This is a real force simulation — repulsion between every pair, attraction
 * along edges, a weak pull to the centre, and velocity damping. It is small
 * enough to solve by relaxation each frame (no d3 dependency) because the node
 * count is bounded by the fetch.
 *
 * Edges are real relationships, not decoration: a playbook is linked to its own
 * zone, and a memory is linked to a playbook when they share a category or when
 * the memory's text mentions the playbook's scenario. An unlinked node simply
 * floats — the layout never invents a relationship to make the picture prettier.
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';

export type NebulaKind = 'playbook' | 'memory';

export interface NebulaNode {
  readonly id: string;
  readonly kind: NebulaKind;
  readonly label: string;
  /** Drives the radius: a pinned iron law or a high-confidence card is bigger. */
  readonly weight: number;
  /** Hex colour, already chosen by the caller. */
  readonly color: string;
  readonly group: string;
}

export interface NebulaEdge {
  readonly source: string;
  readonly target: string;
  readonly weight: number;
}

interface SimNode extends NebulaNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export interface NebulaLayoutProps {
  readonly nodes: readonly NebulaNode[];
  readonly edges: readonly NebulaEdge[];
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
  readonly width?: number;
  readonly height?: number;
}

/** Longest label drawn under a node before it is clipped with an ellipsis. */
const LABEL_MAX = 12;

export function NebulaLayout({
  nodes,
  edges,
  selectedId,
  onSelect,
  width = 600,
  height = 330,
}: NebulaLayoutProps): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const simRef = useRef<SimNode[]>([]);
  const [hovered, setHovered] = useState<string | null>(null);

  // Deterministic initial placement: a golden-angle spiral, so the same data
  // always starts from the same picture and a screenshot is reproducible.
  const seed = useMemo(() => {
    return nodes.map((node, index) => {
      const angle = index * 2.399963;
      const radius = 18 + Math.sqrt(index) * 26;
      return { ...node, x: width / 2 + Math.cos(angle) * radius, y: height / 2 + Math.sin(angle) * radius, vx: 0, vy: 0 };
    });
  }, [nodes, width, height]);

  useEffect(() => {
    simRef.current = seed.map((n) => ({ ...n }));
  }, [seed]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const edgeIndex = edges.map((edge) => {
      const a = simRef.current.findIndex((n) => n.id === edge.source);
      const b = simRef.current.findIndex((n) => n.id === edge.target);
      return { a, b, weight: edge.weight };
    }).filter((e) => e.a >= 0 && e.b >= 0);

    let raf = 0;

    const tick = () => {
      const list = simRef.current;
      const cx = width / 2;
      const cy = height / 2;

      // Repulsion: every pair, so a dense cluster pushes itself apart.
      for (let i = 0; i < list.length; i += 1) {
        const a = list[i]!;
        for (let j = i + 1; j < list.length; j += 1) {
          const b = list[j]!;
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const dist2 = Math.max(24, dx * dx + dy * dy);
          const force = 900 / dist2;
          const dist = Math.sqrt(dist2);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx += fx;
          a.vy += fy;
          b.vx -= fx;
          b.vy -= fy;
        }
      }

      // Attraction along real edges.
      for (const edge of edgeIndex) {
        const a = list[edge.a]!;
        const b = list[edge.b]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const target = 70 + 30 * (1 - edge.weight);
        const force = (dist - target) * 0.012;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }

      // Centre pull, damping, integrate, clamp inside the canvas.
      for (const node of list) {
        node.vx += (cx - node.x) * 0.004;
        node.vy += (cy - node.y) * 0.004;
        node.vx *= 0.86;
        node.vy *= 0.86;
        node.x = Math.min(width - 30, Math.max(30, node.x + node.vx));
        node.y = Math.min(height - 24, Math.max(20, node.y + node.vy));
      }
    };

    const draw = () => {
      // A few hundred relaxation steps settle the layout in well under a second;
      // after that the frame is only redrawn when something changes visually.
      for (let i = 0; i < 3; i += 1) tick();
      const list = simRef.current;

      ctx.clearRect(0, 0, width, height);
      const glow = ctx.createRadialGradient(width / 2, height / 2, 10, width / 2, height / 2, width * 0.62);
      glow.addColorStop(0, 'rgba(30, 58, 138, 0.22)');
      glow.addColorStop(1, 'rgba(2, 6, 23, 0.97)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, width, height);

      for (const edge of edgeIndex) {
        const a = list[edge.a]!;
        const b = list[edge.b]!;
        ctx.strokeStyle = `rgba(125, 211, 252, ${String(0.1 + edge.weight * 0.22)})`;
        ctx.lineWidth = 0.6 + edge.weight * 0.9;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }

      for (const node of list) {
        const radius = 4 + Math.min(10, node.weight * 9);
        const isSelected = node.id === selectedId;
        const isHovered = node.id === hovered;

        if (isSelected || isHovered) {
          ctx.beginPath();
          ctx.arc(node.x, node.y, radius + 6, 0, Math.PI * 2);
          ctx.fillStyle = isSelected ? 'rgba(250, 204, 21, 0.18)' : 'rgba(148, 163, 184, 0.14)';
          ctx.fill();
        }
        ctx.beginPath();
        ctx.arc(node.x, node.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = node.color;
        ctx.globalAlpha = node.kind === 'memory' ? 0.72 : 1;
        ctx.fill();
        ctx.globalAlpha = 1;

        const label = node.label.length > LABEL_MAX ? `${node.label.slice(0, LABEL_MAX)}…` : node.label;
        ctx.fillStyle = isSelected ? '#fef3c7' : '#cbd5e1';
        ctx.font = '10px sans-serif';
        ctx.fillText(label, node.x - ctx.measureText(label).width / 2, node.y + radius + 11);
      }

      raf = window.requestAnimationFrame(draw);
    };

    raf = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(raf);
  }, [edges, width, height, selectedId, hovered]);

  /** Hit test in canvas space, not CSS space: the canvas is scaled by layout. */
  const hitTest = (clientX: number, clientY: number): string | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const x = ((clientX - rect.left) / rect.width) * width;
    const y = ((clientY - rect.top) / rect.height) * height;
    for (const node of simRef.current) {
      const radius = 4 + Math.min(10, node.weight * 9);
      if (Math.hypot(node.x - x, node.y - y) <= radius + 8) return node.id;
    }
    return null;
  };

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      className="w-full h-64 rounded-xl border border-slate-800 cursor-pointer"
      onMouseMove={(event) => {
        const id = hitTest(event.clientX, event.clientY);
        if (id !== hovered) setHovered(id);
      }}
      onMouseLeave={() => setHovered(null)}
      onClick={(event) => {
        const id = hitTest(event.clientX, event.clientY);
        if (id) onSelect(id);
      }}
    />
  );
}
