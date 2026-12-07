import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { BookOpen, Lock, Sparkles, Upload } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { PlaybookRecord } from '../types/town';

interface StarNode {
  playbook: PlaybookRecord;
  x: number;
  y: number;
  r: number;
}

const FALLBACK_PLAYBOOKS: PlaybookRecord[] = [
  {
    playbook_id: 'pb-1',
    scope_zone_id: 'zone.foundry',
    when_scenario: '封装 Python CLI 工具时依赖宿主机缺失',
    do_rule: '优先使用 data/bin/uv 隔离创建 .venv，严禁污染系统 Python',
    pitfall_warning: '禁止直接 pip install --break-system-packages',
    confidence_score: 0.94,
    is_pinned_iron_law: true,
    status: 'ACTIVE',
    updated_at: new Date().toISOString(),
  },
  {
    playbook_id: 'pb-2',
    scope_zone_id: 'zone.citadel',
    when_scenario: '员工工具调用返回超过 256KB 大日志',
    do_rule: '自动转存物流驿站 0444 并仅返回 URI + 头部摘要',
    pitfall_warning: '大报文直塞消息体会导致前缀缓存失效',
    confidence_score: 0.85,
    is_pinned_iron_law: false,
    status: 'ACTIVE',
    updated_at: new Date().toISOString(),
  },
  {
    playbook_id: 'pb-3',
    scope_zone_id: 'zone.perception',
    when_scenario: '端侧短信包含账单或快递通知',
    do_rule: '幂等指纹去重后自动写入生活代办账本并换算农历提醒',
    pitfall_warning: '禁止在未核验情况下重复派单外呼',
    confidence_score: 0.82,
    is_pinned_iron_law: false,
    status: 'ACTIVE',
    updated_at: new Date().toISOString(),
  },
];

export function LibraryNebulaView() {
  const addToast = useTownStore((s) => s.addToast);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const starsRef = useRef<StarNode[]>([]);

  const [playbooks, setPlaybooks] = useState<PlaybookRecord[]>(FALLBACK_PLAYBOOKS);
  const [selected, setSelected] = useState<PlaybookRecord | null>(FALLBACK_PLAYBOOKS[0] ?? null);
  const [editRule, setEditRule] = useState(FALLBACK_PLAYBOOKS[0]?.do_rule ?? '');
  const [docTitle, setDocTitle] = useState('');
  const [docContent, setDocContent] = useState('');

  const loadPlaybooks = async () => {
    try {
      const res = await townApi.getPlaybooks();
      if (res.playbooks.length > 0) {
        setPlaybooks(res.playbooks);
        setSelected(res.playbooks[0] ?? null);
        setEditRule(res.playbooks[0]?.do_rule ?? '');
      }
    } catch {
      // Keep fallback nebula stars
    }
  };

  useEffect(() => {
    void loadPlaybooks();
  }, []);

  // 2D Canvas force-directed starfield (Zero WebGL!)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const cx = w / 2;
    const cy = h / 2;

    const nodes: StarNode[] = playbooks.map((pb, idx) => {
      const angle = (idx / Math.max(1, playbooks.length)) * Math.PI * 2;
      const dist = 58 + (idx % 3) * 44;
      return {
        playbook: pb,
        x: cx + Math.cos(angle) * dist,
        y: cy + Math.sin(angle) * dist * 0.72,
        r: 7 + Math.round((pb.confidence_score ?? 0.7) * 9),
      };
    });
    starsRef.current = nodes;

    let raf = 0;
    const draw = (t: number) => {
      ctx.clearRect(0, 0, w, h);
      const grad = ctx.createRadialGradient(cx, cy, 12, cx, cy, w * 0.6);
      grad.addColorStop(0, 'rgba(30, 58, 138, 0.28)');
      grad.addColorStop(1, 'rgba(2, 6, 23, 0.96)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Constellation links
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.22)';
      ctx.lineWidth = 1;
      for (let i = 0; i < nodes.length; i += 1) {
        const a = nodes[i]!;
        const b = nodes[(i + 1) % nodes.length]!;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }

      // Draw stars scaled by heat/confidence
      nodes.forEach((node, idx) => {
        const pulse = 1 + Math.sin(t * 0.003 + idx) * 0.1;
        const isSel = selected?.playbook_id === node.playbook.playbook_id;
        const color = node.playbook.is_pinned_iron_law ? '#facc15' : '#38bdf8';

        ctx.beginPath();
        ctx.arc(node.x, node.y, node.r * pulse + (isSel ? 5 : 2), 0, Math.PI * 2);
        ctx.fillStyle = node.playbook.is_pinned_iron_law
          ? 'rgba(250, 204, 21, 0.2)'
          : 'rgba(56, 189, 248, 0.18)';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(node.x, node.y, node.r * pulse, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();

        ctx.fillStyle = '#e2e8f0';
        ctx.font = '11px sans-serif';
        ctx.fillText(node.playbook.scope_zone_id, node.x - 24, node.y + node.r + 14);
      });

      raf = window.requestAnimationFrame(draw);
    };

    raf = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(raf);
  }, [playbooks, selected?.playbook_id]);

  const handleCanvasClick = (e: MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const x = (e.clientX - rect.left) * scaleX;
    const y = (e.clientY - rect.top) * scaleY;

    const hit = starsRef.current.find((s) => Math.hypot(s.x - x, s.y - y) <= s.r + 10);
    if (hit) {
      setSelected(hit.playbook);
      setEditRule(hit.playbook.do_rule);
    }
  };

  const handleTogglePin = async () => {
    if (!selected) return;
    try {
      await townApi.patchPlaybook(selected.playbook_id, {
        is_pinned_iron_law: !selected.is_pinned_iron_law,
        do_rule: editRule,
      });
      await loadPlaybooks();
      addToast({ title: '经验卡已更新', message: '战前 Top-6 注入权重已同步', level: 'info' });
    } catch (err) {
      addToast({ title: '更新失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  const handleUploadDoc = async () => {
    if (!docTitle.trim() || !docContent.trim()) return;
    try {
      await townApi.uploadLibraryDoc({ title: docTitle.trim(), content: docContent.trim() });
      setDocTitle('');
      setDocContent('');
      await loadPlaybooks();
      addToast({ title: '文档已入馆消毒沉淀', message: '经 PlaybookSanitizer 清洗后写入记忆库', level: 'info' });
    } catch (err) {
      addToast({ title: '上传失败', message: err instanceof Error ? err.message : '失败', level: 'error' });
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-3">
        <div className="lg:col-span-3 p-3 rounded-2xl bg-slate-950/90 border border-amber-400/30 space-y-2">
          <div className="flex items-center justify-between text-amber-200">
            <span className="flex items-center gap-1.5 font-medium">
              <Sparkles className="w-4 h-4 text-amber-400" />
              <span>力导向星云记忆图（2D Canvas · 金星为锁死铁律）</span>
            </span>
            <span className="text-[11px] text-slate-400">点击恒星节点编辑/锁定</span>
          </div>
          <canvas
            ref={canvasRef}
            width={560}
            height={310}
            onClick={handleCanvasClick}
            className="w-full h-64 rounded-xl border border-slate-800 cursor-pointer"
          />
        </div>

        <div className="lg:col-span-2 p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 flex flex-col justify-between gap-3">
          {selected ? (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-cyan-300">{selected.scope_zone_id}</span>
                <span className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 font-mono text-[10px]">
                  置信度 {(selected.confidence_score * 100).toFixed(0)}%
                </span>
              </div>
              <div className="text-slate-200 font-medium">场景：{selected.when_scenario}</div>
              <textarea
                rows={4}
                value={editRule}
                onChange={(e) => setEditRule(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-700 p-2 text-slate-100"
              />
              <div className="text-[11px] text-rose-300 bg-rose-950/40 border border-rose-500/30 rounded-xl p-2">
                避坑警示：{selected.pitfall_warning}
              </div>
              <button
                type="button"
                onClick={() => void handleTogglePin()}
                className="w-full py-2 rounded-xl bg-amber-500/25 hover:bg-amber-500/35 border border-amber-400/45 text-amber-100 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Lock className="w-3.5 h-3.5" />
                <span>{selected.is_pinned_iron_law ? '保存规则（已锁死铁律）' : '保存并锁死为最高铁律'}</span>
              </button>
            </div>
          ) : (
            <div className="text-slate-500 py-12 text-center">点击星云节点查看经验卡</div>
          )}
        </div>
      </div>

      <div className="p-3.5 rounded-2xl bg-slate-900/75 border border-slate-800 space-y-2">
        <div className="font-medium text-sky-200 flex items-center gap-1.5">
          <BookOpen className="w-3.5 h-3.5" />
          <span>手动投喂文档进经验整理室（自动防投毒安检）</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <input
            value={docTitle}
            onChange={(e) => setDocTitle(e.target.value)}
            placeholder="经验标题"
            className="rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 text-slate-100"
          />
          <input
            value={docContent}
            onChange={(e) => setDocContent(e.target.value)}
            placeholder="核心规则与避坑正文"
            className="rounded-xl bg-slate-950 border border-slate-700 px-3 py-1.5 text-slate-100"
          />
          <button
            type="button"
            onClick={() => void handleUploadDoc()}
            className="px-3 py-1.5 rounded-xl bg-sky-500/25 border border-sky-400/40 text-sky-100 flex items-center justify-center gap-1 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>消毒入库</span>
          </button>
        </div>
      </div>
    </div>
  );
}
