import { useCallback, useEffect, useState } from 'react';
import { CalendarDays, Check, Plus } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';

/**
 * Owner life calendar: bills, birthdays, parcels.
 *
 * Lunar entries store month/day rather than a date, because the lunar calendar
 * shifts every year; the backend converts to `next_due_at` using the owner's
 * timezone.
 */
interface ConciergeItem {
  itemId: string;
  title: string;
  category: string;
  calendarType: string;
  lunarMonth: number | null;
  lunarDay: number | null;
  nextDueAt: string | null;
  status: string;
}

const CATEGORIES = [
  'BIRTHDAY_ANNIV',
  'BILL_RENEWAL',
  'PARCEL_TRAVEL',
  'SHOPPING_ERRAND',
  'HEALTH_NOTE',
] as const;

export function ConciergeCalendarView() {
  const addToast = useTownStore((s) => s.addToast);
  const [items, setItems] = useState<ConciergeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<string>(CATEGORIES[0]);
  const [calendarType, setCalendarType] = useState<'SOLAR' | 'LUNAR'>('SOLAR');
  const [lunarMonth, setLunarMonth] = useState('8');
  const [lunarDay, setLunarDay] = useState('15');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await townApi.getConcierge();
      const rows = (res.items ?? []) as Array<Record<string, unknown>>;
      setItems(
        rows.map((row) => ({
          itemId: String(row['item_id'] ?? ''),
          title: String(row['title'] ?? ''),
          category: String(row['category'] ?? ''),
          calendarType: String(row['calendar_type'] ?? 'SOLAR'),
          lunarMonth: row['lunar_month'] === null ? null : Number(row['lunar_month']),
          lunarDay: row['lunar_day'] === null ? null : Number(row['lunar_day']),
          nextDueAt: row['next_due_at'] ? String(row['next_due_at']) : null,
          status: String(row['status'] ?? 'UPCOMING'),
        })),
      );
    } catch {
      addToast({ title: '生活代办读取失败', message: '请检查 /api/concierge', level: 'error' });
    } finally {
      setLoading(false);
    }
  }, [addToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    if (!title.trim()) return;
    setSaving(true);
    try {
      await townApi.createConcierge({
        title: title.trim(),
        category,
        calendarType,
        ...(calendarType === 'LUNAR'
          ? { lunarMonth: Number(lunarMonth), lunarDay: Number(lunarDay) }
          : {}),
      });
      setTitle('');
      await load();
      addToast({ title: '已加入代办账本', message: title.trim(), level: 'info' });
    } catch {
      addToast({ title: '新增失败', message: '请稍后重试', level: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const complete = async (itemId: string) => {
    try {
      await townApi.updateConcierge(itemId, { status: 'DONE' });
      await load();
    } catch {
      addToast({ title: '标记失败', message: '请稍后重试', level: 'error' });
    }
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="p-3 rounded-2xl bg-slate-900/75 border border-orange-500/30">
        <div className="flex items-center gap-2 text-orange-200 mb-2">
          <CalendarDays className="w-4 h-4 text-orange-400" />
          <span>生活代办账本（公历 / 农历）</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="事项标题"
            className="flex-1 min-w-[9rem] px-2.5 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100"
          />
          <select
            value={category}
            onChange={(event) => setCategory(event.target.value)}
            className="px-2 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-200"
          >
            {CATEGORIES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
          <select
            value={calendarType}
            onChange={(event) => setCalendarType(event.target.value as 'SOLAR' | 'LUNAR')}
            className="px-2 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-200"
          >
            <option value="SOLAR">公历</option>
            <option value="LUNAR">农历</option>
          </select>

          {calendarType === 'LUNAR' && (
            <>
              <input
                value={lunarMonth}
                onChange={(event) => setLunarMonth(event.target.value)}
                type="number"
                min={1}
                max={12}
                className="w-16 px-2 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-200"
                aria-label="农历月"
              />
              <input
                value={lunarDay}
                onChange={(event) => setLunarDay(event.target.value)}
                type="number"
                min={1}
                max={30}
                className="w-16 px-2 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-200"
                aria-label="农历日"
              />
            </>
          )}

          <button
            type="button"
            disabled={saving || !title.trim()}
            onClick={() => void create()}
            className="px-2.5 py-1.5 rounded-xl bg-orange-500/25 hover:bg-orange-500/40 border border-orange-400/45 text-orange-100 flex items-center gap-1 disabled:opacity-40"
          >
            <Plus className="w-3 h-3" />
            <span>新增</span>
          </button>
        </div>
      </div>

      {loading ? (
        <div className="p-6 rounded-2xl bg-slate-900/60 border border-slate-800 text-slate-400">
          读取中…
        </div>
      ) : items.length === 0 ? (
        <div className="p-6 rounded-2xl bg-slate-900/60 border border-slate-800 text-slate-400">
          暂无代办。感知站捕获账单/快递，或在此手动添加。
        </div>
      ) : (
        <ul className="space-y-2">
          {items.map((item) => (
            <li
              key={item.itemId}
              className="flex items-center justify-between gap-3 p-3 rounded-2xl bg-slate-900/70 border border-slate-800"
            >
              <div className="min-w-0">
                <div className="font-semibold text-slate-100 truncate">{item.title}</div>
                <div className="text-[10px] text-slate-400">
                  {item.category} ·{' '}
                  {item.calendarType === 'LUNAR'
                    ? `农历 ${item.lunarMonth ?? '-'} 月 ${item.lunarDay ?? '-'} 日`
                    : '公历'}{' '}
                  · {item.status}
                </div>
                {item.nextDueAt && (
                  <div className="text-[10px] text-slate-500 font-mono">
                    下次 {new Date(item.nextDueAt).toLocaleString()}
                  </div>
                )}
              </div>
              {item.status !== 'DONE' && (
                <button
                  type="button"
                  onClick={() => void complete(item.itemId)}
                  className="shrink-0 px-2.5 py-1.5 rounded-xl bg-emerald-500/20 border border-emerald-400/40 text-emerald-100 flex items-center gap-1"
                >
                  <Check className="w-3 h-3" />
                  <span>完成</span>
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
