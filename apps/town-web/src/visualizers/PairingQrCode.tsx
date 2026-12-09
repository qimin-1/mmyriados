/**
 * A real, scannable QR code for pairing.
 *
 * The panel used to draw a decorative "code matrix" — the file said so itself
 * ("not a scannable QR") — so the phone's camera could never read it and the
 * operator had to type 8 characters by hand. `qrcode` renders a genuine symbol.
 *
 * The payload is what the phone needs, not just the short code: the server
 * address and the code together, so scanning is enough to pair. The address is
 * taken from the browser's own location, which is the address the phone can
 * reach by construction — filling in the server's configured base URL instead
 * would produce a QR that only works from inside the server.
 */
import { useEffect, useRef, useState, type ReactElement } from 'react';
import QRCode from 'qrcode';

export interface PairingQrCodeProps {
  /** The 8-character pairing code. */
  readonly code: string;
  /** ISO timestamp; the code stops working after this. */
  readonly expiresAt: string;
  readonly deviceType: string;
  /** Pixel size of the rendered symbol. */
  readonly size?: number;
}

/** The text a phone scans; also what a manual reader can copy out. */
export function buildPairingPayload(input: {
  baseUrl: string;
  code: string;
  deviceType: string;
}): string {
  const params = new URLSearchParams({ code: input.code, device: input.deviceType });
  return `${input.baseUrl.replace(/\/+$/, '')}/pair?${params.toString()}`;
}

export function PairingQrCode({
  code,
  expiresAt,
  deviceType,
  size = 168,
}: PairingQrCodeProps): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [payload, setPayload] = useState('');

  useEffect(() => {
    if (!canvasRef.current) return;
    // Origin only: the phone must reach the same host the console is on.
    const baseUrl = window.location.origin;
    const text = buildPairingPayload({ baseUrl, code, deviceType });
    setPayload(text);

    void QRCode.toCanvas(canvasRef.current, text, {
      width: size,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f172a', light: '#e2e8f0' },
    }).catch((err: unknown) => {
      // A canvas that cannot be drawn is reported, not silently blank: the
      // operator needs to know the fallback is typing the code.
      setError(err instanceof Error ? err.message : 'QR 渲染失败');
    });
  }, [code, deviceType, size]);

  const expiresInSec = Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));

  return (
    <div className="flex flex-col items-center gap-1.5">
      <canvas ref={canvasRef} width={size} height={size} className="rounded-lg bg-slate-200 p-1.5" />
      {error ? (
        <div className="text-[10px] text-rose-300 font-mono">{error}（请手输下方配对码）</div>
      ) : (
        <div className="text-[10px] text-slate-500 font-mono break-all max-w-[190px] text-center">
          {payload}
        </div>
      )}
      <div className="text-[10px] text-slate-500">
        {expiresInSec > 0 ? `有效 ${expiresInSec}s` : '已过期，请重新生成'}
      </div>
    </div>
  );
}