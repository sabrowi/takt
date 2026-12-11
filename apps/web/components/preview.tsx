'use client';
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Button, ErrorBox, Spinner } from './ui';

/**
 * Prototype preview on the isolated preview origin (different port, signed short-lived URL, CSP without
 * network). The iframe is sandboxed with scripts only — no same-origin, forms, popups or top navigation.
 */
export function PrototypePreview({ versionId, height = 520 }: { versionId: string; height?: number }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    api(`/artifacts/${versionId}/preview-url?host=${encodeURIComponent(location.hostname)}`)
      .then((r) => setUrl(r.url))
      .catch((e) => setError(e.message));
  }, [versionId]);
  if (error) return <ErrorBox error={error} />;
  if (!url)
    return (
      <div className="flex items-center gap-2 text-[13px] text-muted">
        <Spinner /> Menyiapkan preview…
      </div>
    );
  return (
    <div>
      <div className="mb-2 flex items-center gap-2">
        <Button size="sm" variant={mobile ? 'default' : 'primary'} onClick={() => setMobile(false)}>
          Desktop
        </Button>
        <Button size="sm" variant={mobile ? 'primary' : 'default'} onClick={() => setMobile(true)}>
          Mobile
        </Button>
        <span className="text-xs text-muted">Preview terisolasi: origin terpisah, tanpa akses jaringan dan tanpa cookie dashboard.</span>
      </div>
      <div className="flex justify-center rounded-md border border-line bg-panel-2 p-2">
        <iframe title="Prototype" src={url} sandbox="allow-scripts" referrerPolicy="no-referrer" className="rounded-sm border border-line bg-white" style={{ width: mobile ? 390 : '100%', height }} />
      </div>
    </div>
  );
}
