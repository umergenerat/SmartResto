import React, { useState, useRef, useEffect } from 'react';
import {
  Download,
  Upload,
  Copy,
  Check,
  RefreshCw,
  Smartphone,
  QrCode,
  Scan,
  Pause,
  Play,
  RotateCcw,
  Clock,
  CheckCircle2,
  Loader2,
  Crosshair,
  ZoomIn,
  Flashlight,
  SwitchCamera
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import { Meal, Beneficiaries, ScheduleMode, ReferenceIngredient, ApiSettings, ArchivedEvaluation } from '../types';
import {
  QR_SCAN_STORAGE_KEY,
  QR_GEN_STORAGE_KEY,
  ScannedPartState,
  ScanSessionState,
  idbGet,
  idbSet,
  idbRemove,
  persistDataSlice,
  getSessionParts,
  getCapturedFramesCount,
  notifyScanSessionUpdated
} from '../lib/syncStorage';

const LEGACY_QR_SCAN_STORAGE_KEY = 'smartresto_qr_scan_state';
const QR_INTERVAL_MS = 250;
const CHUNK_SIZE = 250;
const DEFAULT_FRAME_MS = 350;

interface SyncPanelProps {
  mode: ScheduleMode; setMode: React.Dispatch<React.SetStateAction<ScheduleMode>>;
  beneficiaries: Beneficiaries; setBeneficiaries: React.Dispatch<React.SetStateAction<Beneficiaries>>;
  meals: Meal[]; setMeals: React.Dispatch<React.SetStateAction<Meal[]>>;
  referenceIngredients: ReferenceIngredient[]; setReferenceIngredients: React.Dispatch<React.SetStateAction<ReferenceIngredient[]>>;
  apiSettings: ApiSettings; setApiSettings: React.Dispatch<React.SetStateAction<ApiSettings>>;
  archivedEvaluations: ArchivedEvaluation[]; setArchivedEvaluations: React.Dispatch<React.SetStateAction<ArchivedEvaluation[]>>;
}

interface QrFrame {
  value: string;
  partKey: string;
  partLabel: string;
  partIndex: number;
  totalParts: number;
  chunkIndex: number;
  partTotalChunks: number;
}

interface GenPartSummary {
  partKey: string;
  label: string;
  totalChunks: number;
  startFrameIndex: number;
}

function computeSyncSessionId(parts: { partKey: string; chunks: string[] }[]): string {
  let hash = 0x811c9dc5;
  for (const p of parts) {
    for (let i = 0; i < p.partKey.length; i++) {
      hash ^= p.partKey.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    for (const ch of p.chunks) {
      for (let i = 0; i < ch.length; i++) {
        hash ^= ch.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
    }
  }
  return (hash >>> 0).toString(36).slice(0, 6).padStart(4, '0');
}

function mergeById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const map = new Map(existing.map(item => [item.id, item]));
  for (const item of incoming) {
    map.set(item.id, item);
  }
  return Array.from(map.values());
}

function getPartLabel(partKey: string): string {
  if (partKey === 'cfg') return 'الإعدادات والمستفيدون';
  if (partKey === 'ref') return 'المواد المرجعية';
  if (partKey.startsWith('ref:')) {
    const idx = parseInt(partKey.split(':')[1], 10);
    return `المواد المرجعية (دفعة ${isNaN(idx) ? 1 : idx + 1})`;
  }
  if (partKey === 'meals') return 'الوجبات';
  if (partKey.startsWith('meals:')) {
    const idx = parseInt(partKey.split(':')[1], 10);
    return `الوجبات (دفعة ${isNaN(idx) ? 1 : idx + 1})`;
  }
  if (partKey === 'eval') return 'التقييمات المؤرشفة';
  if (partKey.startsWith('eval:')) {
    const idx = parseInt(partKey.split(':')[1], 10);
    return `التقييمات المؤرشفة (${isNaN(idx) ? 1 : idx + 1})`;
  }
  return 'بيانات المزامنة';
}

function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  if (s === 0) return 'أقل من ثانية';
  if (s < 60) return `${s} ثانية`;
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return secs > 0 ? `${mins} د و ${secs} ث` : `${mins} دقيقة`;
}

async function compressToPayload(obj: unknown): Promise<string> {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let rawBin = '';
  for (let i = 0; i < bytes.length; i++) {
    rawBin += String.fromCharCode(bytes[i]);
  }
  const b64Payload = 'b64:' + btoa(rawBin);

  if (typeof CompressionStream !== 'undefined') {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
      const buf = await new Response(stream).arrayBuffer();
      const compBytes = new Uint8Array(buf);
      let gzBin = '';
      for (let i = 0; i < compBytes.length; i++) {
        gzBin += String.fromCharCode(compBytes[i]);
      }
      const gzPayload = 'gz:' + btoa(gzBin);
      return gzPayload.length < b64Payload.length ? gzPayload : b64Payload;
    } catch {
      return b64Payload;
    }
  }
  return b64Payload;
}

async function decompressPayload<T = any>(encoded: string): Promise<T> {
  if (encoded.startsWith('gz:')) {
    const bin = atob(encoded.slice(3));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const text = await new Response(stream).text();
    return JSON.parse(text);
  }
  const raw = encoded.startsWith('b64:') ? encoded.slice(4) : encoded;
  const bin = atob(raw);
  try {
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const decoded = new TextDecoder().decode(bytes);
    return JSON.parse(decoded);
  } catch {
    const decoded = decodeURIComponent(bin);
    return JSON.parse(decoded);
  }
}

export default function SyncPanel({
  mode, setMode,
  beneficiaries, setBeneficiaries,
  meals, setMeals,
  referenceIngredients, setReferenceIngredients,
  apiSettings, setApiSettings,
  archivedEvaluations, setArchivedEvaluations
}: SyncPanelProps) {
  const [msg, setMsg] = useState('');
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pasteData, setPasteData] = useState('');

  // QR Generator State (restored from sessionStorage if switching tabs)
  const [isGeneratingQR, setIsGeneratingQR] = useState(false);
  const [isPreparingQR, setIsPreparingQR] = useState(false);
  const [isQRPaused, setIsQRPaused] = useState(false);
  const [qrIntervalMs, setQrIntervalMs] = useState<number>(QR_INTERVAL_MS);
  const [qrFrames, setQrFrames] = useState<QrFrame[]>(() => {
    try {
      const saved = sessionStorage.getItem(QR_GEN_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        return Array.isArray(parsed?.frames) ? parsed.frames : [];
      }
    } catch {}
    return [];
  });
  const [genParts, setGenParts] = useState<GenPartSummary[]>(() => {
    try {
      const saved = sessionStorage.getItem(QR_GEN_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        return Array.isArray(parsed?.parts) ? parsed.parts : [];
      }
    } catch {}
    return [];
  });
  const [chunkIdx, setChunkIdx] = useState<number>(() => {
    try {
      const saved = sessionStorage.getItem(QR_GEN_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        return typeof parsed?.chunkIdx === 'number' ? parsed.chunkIdx : 0;
      }
    } catch {}
    return 0;
  });

  // QR Scanner State (Sectioned + Legacy support)
  const [isScanningQR, setIsScanningQR] = useState(false);
  const [scanSession, setScanSession] = useState<ScanSessionState | null>(null);
  const [legacyProgress, setLegacyProgress] = useState({ current: 0, total: 0 });
  const [lastLoadedPartMsg, setLastLoadedPartMsg] = useState('');
  const [, setEtaTick] = useState(0);

  // Camera Alignment & Hardware Controls
  const [reticleSize, setReticleSize] = useState<number>(240);
  const [lastQrSeenAt, setLastQrSeenAt] = useState<number>(0);
  const [scanStartedAt, setScanStartedAt] = useState<number>(0);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number; step: number; value: number } | null>(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  const scanSessionRef = useRef<ScanSessionState | null>(null);
  const scannerInstanceRef = useRef<Html5Qrcode | null>(null);
  const legacyChunksRef = useRef<(string | null)[]>([]);
  const legacyTotalRef = useRef<number>(0);
  const lastFrameTimeRef = useRef<number>(0);
  const sessionCapturedRef = useRef<number>(0);
  const pendingApplyRef = useRef<Promise<void>[]>([]);
  const processingPartsRef = useRef<Set<string>>(new Set());

  // Live refs for immediate durable writes inside async QR callbacks
  const mealsRef = useRef<Meal[]>(meals);
  const refIngredientsRef = useRef<ReferenceIngredient[]>(referenceIngredients);
  const archivedEvalRef = useRef<ArchivedEvaluation[]>(archivedEvaluations);

  useEffect(() => { mealsRef.current = meals; }, [meals]);
  useEffect(() => { refIngredientsRef.current = referenceIngredients; }, [referenceIngredients]);
  useEffect(() => { archivedEvalRef.current = archivedEvaluations; }, [archivedEvaluations]);

  // Persist generator broadcast state in sessionStorage so tab switches don't lose position
  useEffect(() => {
    if (qrFrames.length > 0) {
      try {
        sessionStorage.setItem(
          QR_GEN_STORAGE_KEY,
          JSON.stringify({ frames: qrFrames, parts: genParts, chunkIdx })
        );
      } catch {}
    }
  }, [qrFrames, genParts, chunkIdx]);

  const saveScanSession = (session: ScanSessionState) => {
    try {
      localStorage.setItem(QR_SCAN_STORAGE_KEY, JSON.stringify(session));
    } catch {
      // Fallback safely to IndexedDB when localStorage is tight
    }
    void idbSet(QR_SCAN_STORAGE_KEY, session);
    notifyScanSessionUpdated();
  };

  const clearScanProgress = () => {
    scanSessionRef.current = null;
    legacyChunksRef.current = [];
    legacyTotalRef.current = 0;
    pendingApplyRef.current = [];
    processingPartsRef.current.clear();
    sessionCapturedRef.current = 0;
    lastFrameTimeRef.current = Date.now();
    setScanSession(null);
    setLegacyProgress({ current: 0, total: 0 });
    setLastLoadedPartMsg('');
    try {
      localStorage.removeItem(QR_SCAN_STORAGE_KEY);
    } catch {}
    void idbRemove(QR_SCAN_STORAGE_KEY);
    notifyScanSessionUpdated();
  };

  const applyPartData = async (partKey: string, joinedPayload: string) => {
    const payload = await decompressPayload(joinedPayload);

    if (partKey === 'cfg') {
      if (payload.mode) {
        setMode(payload.mode);
        persistDataSlice('mode', payload.mode);
      }
      if (payload.beneficiaries) {
        setBeneficiaries(payload.beneficiaries);
        persistDataSlice('beneficiaries', payload.beneficiaries);
      }
      if (payload.apiSettings) {
        setApiSettings(payload.apiSettings);
        persistDataSlice('apiSettings', payload.apiSettings);
      }
    } else if (partKey === 'ref') {
      if (Array.isArray(payload)) {
        refIngredientsRef.current = payload;
        setReferenceIngredients(payload);
        persistDataSlice('refIngredients', payload);
      }
    } else if (partKey.startsWith('ref:')) {
      if (Array.isArray(payload)) {
        const merged = mergeById(refIngredientsRef.current, payload);
        refIngredientsRef.current = merged;
        setReferenceIngredients(merged);
        persistDataSlice('refIngredients', merged);
      }
    } else if (partKey === 'meals') {
      if (Array.isArray(payload)) {
        mealsRef.current = payload;
        setMeals(payload);
        persistDataSlice('meals', payload);
      }
    } else if (partKey.startsWith('meals:')) {
      if (Array.isArray(payload)) {
        const merged = mergeById(mealsRef.current, payload);
        mealsRef.current = merged;
        setMeals(merged);
        persistDataSlice('meals', merged);
      }
    } else if (partKey === 'eval') {
      if (Array.isArray(payload)) {
        archivedEvalRef.current = payload;
        setArchivedEvaluations(payload);
        persistDataSlice('archivedEvaluations', payload);
      }
    } else if (partKey.startsWith('eval:')) {
      if (Array.isArray(payload)) {
        const merged = mergeById(archivedEvalRef.current, payload);
        archivedEvalRef.current = merged;
        setArchivedEvaluations(merged);
        persistDataSlice('archivedEvaluations', merged);
      }
    }
  };

  // Restore saved partial QR scan progress on mount (localStorage -> IndexedDB fallback)
  // and recover any part that finished scanning right before an accidental exit
  useEffect(() => {
    let mounted = true;
    const restoreSession = async () => {
      try {
        localStorage.removeItem(LEGACY_QR_SCAN_STORAGE_KEY);
        let parsed: ScanSessionState | null = null;

        try {
          const saved = localStorage.getItem(QR_SCAN_STORAGE_KEY);
          if (saved) parsed = JSON.parse(saved);
        } catch {}

        if (!parsed) {
          parsed = await idbGet<ScanSessionState>(QR_SCAN_STORAGE_KEY);
        }

        if (!mounted || !parsed || !parsed.sid || parsed.totalParts <= 0 || parsed.totalFrames <= 0 || !parsed.parts) {
          return;
        }

        const partsList = getSessionParts(parsed);
        const captured = getCapturedFramesCount(parsed);
        let loadedCount = partsList.filter(p => p.loaded).length;

        if (captured > 0 && loadedCount < parsed.totalParts) {
          scanSessionRef.current = parsed;
          setScanSession(parsed);

          // Recover any complete-but-not-yet-applied parts if app closed mid-apply
          const unappliedCompleteParts = partsList.filter(
            p => !p.loaded && p.chunks.length === p.totalChunks && p.chunks.every(Boolean)
          );
          if (unappliedCompleteParts.length > 0) {
            let nextSession = parsed;
            for (const p of unappliedCompleteParts) {
              try {
                await applyPartData(p.partKey, p.chunks.join(''));
                nextSession = {
                  ...nextSession,
                  parts: {
                    ...nextSession.parts,
                    [p.partKey]: { ...p, loaded: true, chunks: [] }
                  }
                };
              } catch (e) {
                console.error('Failed to recover part:', p.partKey, e);
              }
            }
            if (!mounted) return;
            loadedCount = getSessionParts(nextSession).filter(p => p.loaded).length;
            if (loadedCount >= nextSession.totalParts) {
              clearScanProgress();
              setMsg('تم استكمال وحفظ جميع أجزاء البيانات بنجاح!');
            } else {
              scanSessionRef.current = nextSession;
              saveScanSession(nextSession);
              setScanSession(nextSession);
            }
          }
        } else {
          try { localStorage.removeItem(QR_SCAN_STORAGE_KEY); } catch {}
          void idbRemove(QR_SCAN_STORAGE_KEY);
          notifyScanSessionUpdated();
        }
      } catch {
        try { localStorage.removeItem(QR_SCAN_STORAGE_KEY); } catch {}
      }
    };

    void restoreSession();
    return () => { mounted = false; };
  }, []);

  // Protect against accidental app exit / backgrounding during scanning
  useEffect(() => {
    const flushSession = () => {
      if (scanSessionRef.current) {
        try {
          localStorage.setItem(QR_SCAN_STORAGE_KEY, JSON.stringify(scanSessionRef.current));
        } catch {}
        void idbSet(QR_SCAN_STORAGE_KEY, scanSessionRef.current);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushSession();
        if (isScanningQR) {
          setIsScanningQR(false);
          setMsg('تم إيقاف الكاميرا مؤقتاً عند مغادرة التطبيق مع حفظ جميع البيانات التي تمت مزامنتها. اضغط "استئناف مسح QR" للمتابعة.');
        }
      }
    };

    window.addEventListener('pagehide', flushSession);
    window.addEventListener('beforeunload', flushSession);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushSession);
      window.removeEventListener('beforeunload', flushSession);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isScanningQR]);

  // Audio for feedback
  const beep = (freq = 800, duration = 0.08) => {
    try {
      const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, ctx.currentTime);
      osc.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + duration);
    } catch {}
  };

  const getSyncData = () => {
    return {
      mode,
      beneficiaries,
      meals,
      referenceIngredients,
      apiSettings,
      archivedEvaluations,
      timestamp: new Date().toISOString()
    };
  };

  const handleExportFile = () => {
    const dataStr = JSON.stringify(getSyncData(), null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `smartresto-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setMsg('تم تصدير البيانات بنجاح كملف.');
  };

  const handleCopyText = () => {
    const dataStr = JSON.stringify(getSyncData());
    const bytes = new TextEncoder().encode(dataStr);
    let binString = '';
    for (let i = 0; i < bytes.length; i++) {
      binString += String.fromCharCode(bytes[i]);
    }
    const base64 = btoa(binString);

    navigator.clipboard.writeText(base64).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
      setMsg('تم نسخ البيانات كرمز نصي. يمكنك لصقه في التطبيق الآخر.');
    });
  };

  const loadData = (data: any) => {
    if (data.mode) {
      setMode(data.mode);
      persistDataSlice('mode', data.mode);
    }
    if (data.beneficiaries) {
      setBeneficiaries(data.beneficiaries);
      persistDataSlice('beneficiaries', data.beneficiaries);
    }
    if (data.meals) {
      mealsRef.current = data.meals;
      setMeals(data.meals);
      persistDataSlice('meals', data.meals);
    }
    if (data.referenceIngredients) {
      refIngredientsRef.current = data.referenceIngredients;
      setReferenceIngredients(data.referenceIngredients);
      persistDataSlice('refIngredients', data.referenceIngredients);
    }
    if (data.apiSettings) {
      setApiSettings(data.apiSettings);
      persistDataSlice('apiSettings', data.apiSettings);
    }
    if (data.archivedEvaluations) {
      archivedEvalRef.current = data.archivedEvaluations;
      setArchivedEvaluations(data.archivedEvaluations);
      persistDataSlice('archivedEvaluations', data.archivedEvaluations);
    }
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const result = ev.target?.result as string;
        const data = JSON.parse(result);
        loadData(data);
        setMsg('تم استيراد البيانات من الملف بنجاح!');
      } catch {
        setMsg('حدث خطأ أثناء قراءة الملف. تأكد من أنه ملف صالح.');
      }
    };
    reader.readAsText(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handlePasteData = () => {
    if (!pasteData) return;
    try {
      const base64 = pasteData.trim();
      const binString = atob(base64);

      try {
        const bytes = new Uint8Array(binString.length);
        for (let i = 0; i < binString.length; i++) {
          bytes[i] = binString.charCodeAt(i);
        }
        const decoded = new TextDecoder().decode(bytes);
        const data = JSON.parse(decoded);
        loadData(data);
      } catch {
        const decoded = decodeURIComponent(binString);
        const data = JSON.parse(decoded);
        loadData(data);
      }

      setPasteData('');
      setMsg('تم استيراد البيانات من النص بنجاح!');
    } catch {
      setMsg('النص غير صالح. تأكد من نسخ الرمز بالكامل.');
    }
  };

  // --- QR Generator Logic (Sectioned & Compressed) ---
  const startGeneratingQR = async () => {
    setIsPreparingQR(true);
    setMsg('');
    try {
      const rawParts: { partKey: string; label: string; data: unknown }[] = [
        {
          partKey: 'cfg',
          label: 'الإعدادات والمستفيدون',
          data: { mode, beneficiaries, apiSettings }
        }
      ];

      if (referenceIngredients.length <= 35) {
        rawParts.push({
          partKey: 'ref',
          label: 'المواد المرجعية',
          data: referenceIngredients
        });
      } else {
        for (let i = 0; i < referenceIngredients.length; i += 35) {
          const batchIdx = Math.floor(i / 35);
          rawParts.push({
            partKey: `ref:${batchIdx}`,
            label: `المواد المرجعية (دفعة ${batchIdx + 1})`,
            data: referenceIngredients.slice(i, i + 35)
          });
        }
      }

      if (meals.length <= 6) {
        rawParts.push({
          partKey: 'meals',
          label: 'الوجبات',
          data: meals
        });
      } else {
        for (let i = 0; i < meals.length; i += 6) {
          const batchIdx = Math.floor(i / 6);
          rawParts.push({
            partKey: `meals:${batchIdx}`,
            label: `الوجبات (دفعة ${batchIdx + 1})`,
            data: meals.slice(i, i + 6)
          });
        }
      }

      if (archivedEvaluations.length === 1) {
        rawParts.push({
          partKey: 'eval',
          label: 'التقييمات المؤرشفة',
          data: archivedEvaluations
        });
      } else if (archivedEvaluations.length > 1) {
        for (let i = 0; i < archivedEvaluations.length; i++) {
          rawParts.push({
            partKey: `eval:${i}`,
            label: `التقييمات المؤرشفة (${i + 1})`,
            data: [archivedEvaluations[i]]
          });
        }
      }

      const encodedParts = await Promise.all(
        rawParts.map(async (p) => {
          const payload = await compressToPayload(p.data);
          const cTotal = Math.max(1, Math.ceil(payload.length / CHUNK_SIZE));
          const chunks: string[] = [];
          for (let c = 0; c < cTotal; c++) {
            chunks.push(payload.substring(c * CHUNK_SIZE, (c + 1) * CHUNK_SIZE));
          }
          return { ...p, chunks, cTotal };
        })
      );

      const sid = computeSyncSessionId(encodedParts);
      const totalParts = encodedParts.length;
      const totalFrames = encodedParts.reduce((sum, p) => sum + p.cTotal, 0);

      const frames: QrFrame[] = [];
      const summaries: GenPartSummary[] = [];

      encodedParts.forEach((p, idx) => {
        const pIdx = idx + 1;
        summaries.push({
          partKey: p.partKey,
          label: p.label,
          totalChunks: p.cTotal,
          startFrameIndex: frames.length
        });

        p.chunks.forEach((chunkData, cIdx0) => {
          const cIdx = cIdx0 + 1;
          frames.push({
            value: `P|${sid}|${pIdx}/${totalParts}|${p.partKey}|${cIdx}/${p.cTotal}|${totalFrames}|${chunkData}`,
            partKey: p.partKey,
            partLabel: p.label,
            partIndex: pIdx,
            totalParts,
            chunkIndex: cIdx,
            partTotalChunks: p.cTotal
          });
        });
      });

      setQrFrames(frames);
      setGenParts(summaries);
      setChunkIdx(0);
      setIsQRPaused(false);
      setIsGeneratingQR(true);
    } catch (err) {
      console.error('QR Prepare Error:', err);
      setMsg('تعذر تجهيز رموز QR للمزامنة.');
    } finally {
      setIsPreparingQR(false);
    }
  };

  useEffect(() => {
    let interval: any;
    if (isGeneratingQR && !isQRPaused && qrFrames.length > 0) {
      interval = setInterval(() => {
        setChunkIdx((prev) => (prev + 1) % qrFrames.length);
      }, qrIntervalMs);
    }
    return () => clearInterval(interval);
  }, [isGeneratingQR, isQRPaused, qrFrames, qrIntervalMs]);

  // Smooth live ETA & alignment indicator refresh while scanning
  useEffect(() => {
    if (!isScanningQR) return;
    const timer = setInterval(() => {
      setEtaTick(t => t + 1);
    }, 500);
    return () => clearInterval(timer);
  }, [isScanningQR]);

  // --- QR Scanner Logic ---
  useEffect(() => {
    let html5QrCode: Html5Qrcode | null = null;
    let isComponentMounted = true;

    const configureCameraHardware = async (instance: Html5Qrcode) => {
      if (!isComponentMounted) return;
      scannerInstanceRef.current = instance;

      // Enable continuous autofocus when supported by the device camera
      try {
        const trackCaps = instance.getRunningTrackCapabilities?.() as any;
        if (trackCaps && Array.isArray(trackCaps.focusMode) && trackCaps.focusMode.includes('continuous')) {
          await instance.applyVideoConstraints({
            advanced: [{ focusMode: 'continuous' }]
          } as any);
        }
      } catch {
        // Ignore on browsers that do not support focusMode constraint
      }

      // Detect zoom & torch capabilities
      try {
        const camCaps = instance.getRunningTrackCameraCapabilities?.();
        if (camCaps && isComponentMounted) {
          const zoom = camCaps.zoomFeature?.();
          if (zoom && zoom.isSupported()) {
            const min = zoom.min();
            const max = zoom.max();
            const step = zoom.step() || 0.1;
            const current = zoom.value() ?? min;
            setZoomRange({ min, max: Math.min(max, 4), step, value: current });
          }
          const torch = camCaps.torchFeature?.();
          if (torch && torch.isSupported()) {
            setTorchSupported(true);
            setTorchOn(Boolean(torch.value()));
          }
        }
      } catch {
        // Ignore capability inspection errors
      }
    };

    const startScanner = async () => {
      try {
        html5QrCode = new Html5Qrcode('qr-reader', {
          verbose: false,
          formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE],
          useBarCodeDetectorIfSupported: true
        });
        const config = {
          fps: 30,
          qrbox: (viewfinderWidth: number, viewfinderHeight: number) => {
            const side = Math.max(180, Math.floor(Math.min(viewfinderWidth, viewfinderHeight) * 0.78));
            if (isComponentMounted) setReticleSize(side);
            return { width: side, height: side };
          }
        };

        let isDone = false;
        const stopAndFinalize = (message: string, clearProgress: boolean) => {
          const finalize = () => {
            scannerInstanceRef.current = null;
            if (clearProgress) clearScanProgress();
            if (isComponentMounted) {
              setIsScanningQR(false);
              setMsg(message);
            }
          };

          if (html5QrCode && html5QrCode.isScanning) {
            html5QrCode
              .stop()
              .then(() => {
                html5QrCode?.clear();
                finalize();
              })
              .catch(() => finalize());
          } else {
            finalize();
          }
        };

        const onScanSuccess = (text: string) => {
          if (isDone) return;

          // 1) New Sectioned Protocol: P|sid|pIdx/pTotal|partKey|cIdx/cTotal|totalFrames|chunkData
          if (text.startsWith('P|')) {
            const segs = text.split('|');
            if (segs.length < 7) return;

            const sid = segs[1];
            const [pIdxStr, pTotalStr] = segs[2].split('/');
            const partKey = segs[3];
            const [cIdxStr, cTotalStr] = segs[4].split('/');
            const totalFrames = parseInt(segs[5], 10);
            const chunkData = segs.slice(6).join('|');

            const pIdx = parseInt(pIdxStr, 10);
            const pTotal = parseInt(pTotalStr, 10);
            const cIdx = parseInt(cIdxStr, 10);
            const cTotal = parseInt(cTotalStr, 10);

            if (
              !sid ||
              isNaN(pIdx) || isNaN(pTotal) || pTotal <= 0 ||
              isNaN(cIdx) || isNaN(cTotal) || cTotal <= 0 ||
              isNaN(totalFrames) || totalFrames <= 0 ||
              cIdx < 1 || cIdx > cTotal
            ) {
              return;
            }

            // Signal active optical lock on QR even when scanning a previously captured frame
            if (isComponentMounted) {
              setLastQrSeenAt(Date.now());
            }

            let session = scanSessionRef.current;
            if (!session || session.sid !== sid) {
              session = {
                sid,
                totalParts: pTotal,
                totalFrames,
                parts: {},
                emaMsPerFrame: DEFAULT_FRAME_MS
              };
              pendingApplyRef.current = [];
              processingPartsRef.current.clear();
            }

            const existingPart = session.parts[partKey];
            const part: ScannedPartState = existingPart
              ? { ...existingPart, chunks: [...existingPart.chunks] }
              : {
                  partKey,
                  partIndex: pIdx,
                  totalChunks: cTotal,
                  chunks: new Array(cTotal).fill(null),
                  loaded: false
                };

            if (part.loaded || processingPartsRef.current.has(partKey) || part.chunks[cIdx - 1]) {
              return;
            }

            // Record frame capture timing for live ETA
            const now = Date.now();
            let nextEma = session.emaMsPerFrame || DEFAULT_FRAME_MS;
            if (sessionCapturedRef.current > 0 && lastFrameTimeRef.current > 0) {
              const dt = now - lastFrameTimeRef.current;
              const clamped = Math.min(2000, Math.max(180, dt));
              nextEma = Math.round(nextEma * 0.65 + clamped * 0.35);
            }
            lastFrameTimeRef.current = now;
            sessionCapturedRef.current += 1;

            part.chunks[cIdx - 1] = chunkData;
            const partComplete = part.chunks.length === part.totalChunks && part.chunks.every(Boolean);

            const updatedSession: ScanSessionState = {
              ...session,
              totalParts: pTotal,
              totalFrames,
              emaMsPerFrame: nextEma,
              parts: {
                ...session.parts,
                [partKey]: part
              }
            };

            scanSessionRef.current = updatedSession;
            saveScanSession(updatedSession);
            if (isComponentMounted) {
              setScanSession(updatedSession);
            }

            if (partComplete) {
              processingPartsRef.current.add(partKey);
              beep(1050, 0.12);
              const joined = part.chunks.join('');
              const applyPromise = applyPartData(partKey, joined)
                .then(() => {
                  const latest = scanSessionRef.current;
                  if (!latest || latest.sid !== sid) return;
                  const targetPart = latest.parts[partKey];
                  if (!targetPart) return;

                  const finalizedSession: ScanSessionState = {
                    ...latest,
                    parts: {
                      ...latest.parts,
                      [partKey]: { ...targetPart, loaded: true, chunks: [] }
                    }
                  };
                  scanSessionRef.current = finalizedSession;
                  saveScanSession(finalizedSession);

                  if (isComponentMounted) {
                    setScanSession(finalizedSession);
                    setLastLoadedPartMsg(`تم تحميل وحفظ "${getPartLabel(partKey)}" فوراً!`);
                  }

                  const loadedPartsCount = getSessionParts(finalizedSession).filter(p => p.loaded).length;
                  if (loadedPartsCount >= finalizedSession.totalParts) {
                    isDone = true;
                    Promise.all(pendingApplyRef.current).then(() => {
                      stopAndFinalize('تم مسح وتحميل جميع أجزاء البيانات بنجاح!', true);
                    });
                  }
                })
                .catch((err) => {
                  console.error('Failed to apply part:', partKey, err);
                })
                .finally(() => {
                  processingPartsRef.current.delete(partKey);
                });
              pendingApplyRef.current.push(applyPromise);
            } else {
              beep(800, 0.07);
            }
            return;
          }

          // 2) Legacy Single-Blob Protocol fallback: m/n|base64
          const parts = text.split('|');
          if (parts.length >= 2) {
            const header = parts[0].split('/');
            if (header.length === 2) {
              const m = parseInt(header[0], 10);
              const n = parseInt(header[1], 10);
              const dataPart = parts.slice(1).join('|');

              if (isNaN(m) || isNaN(n) || n <= 0) return;

              if (isComponentMounted) {
                setLastQrSeenAt(Date.now());
              }

              if (legacyTotalRef.current === 0 || legacyTotalRef.current !== n) {
                legacyTotalRef.current = n;
                legacyChunksRef.current = new Array(n).fill(null);
              }

              if (m > 0 && m <= n && !legacyChunksRef.current[m - 1]) {
                legacyChunksRef.current[m - 1] = dataPart;
                const currentCount = legacyChunksRef.current.filter(Boolean).length;
                if (isComponentMounted) {
                  setLegacyProgress({ current: currentCount, total: n });
                }
                beep(800, 0.08);

                if (currentCount === n) {
                  isDone = true;
                  const fullBase64 = legacyChunksRef.current.join('');
                  try {
                    const binString = atob(fullBase64);
                    try {
                      const bytes = new Uint8Array(binString.length);
                      for (let i = 0; i < binString.length; i++) {
                        bytes[i] = binString.charCodeAt(i);
                      }
                      const decoded = new TextDecoder().decode(bytes);
                      loadData(JSON.parse(decoded));
                    } catch {
                      const decoded = decodeURIComponent(binString);
                      loadData(JSON.parse(decoded));
                    }
                    stopAndFinalize('تم مسح واستيراد البيانات عبر QR بنجاح!', true);
                  } catch {
                    stopAndFinalize('حدث خطأ في تجميع أو معالجة بيانات الـ QR.', true);
                  }
                }
              }
            }
          }
        };

        try {
          await html5QrCode.start({ facingMode }, config, onScanSuccess, () => {});
          await configureCameraHardware(html5QrCode);
        } catch {
          if (isComponentMounted) {
            const fallbackMode = facingMode === 'environment' ? 'user' : 'environment';
            try {
              await html5QrCode.start({ facingMode: fallbackMode }, config, onScanSuccess, () => {});
              await configureCameraHardware(html5QrCode);
            } catch {
              if (isComponentMounted) setMsg('تعذر الوصول إلى الكاميرا. يرجى التأكد من الصلاحيات.');
            }
          }
        }
      } catch (err) {
        console.error('QR Scanner Error:', err);
        if (isComponentMounted) {
          setMsg('تعذر تشغيل الكاميرا.');
        }
      }
    };

    if (isScanningQR) {
      setMsg('');
      setScanStartedAt(Date.now());
      setLastQrSeenAt(0);
      setZoomRange(null);
      setTorchSupported(false);
      setTorchOn(false);
      lastFrameTimeRef.current = Date.now();
      sessionCapturedRef.current = 0;

      const t = setTimeout(() => {
        if (isComponentMounted) startScanner();
      }, 100);

      return () => {
        clearTimeout(t);
        isComponentMounted = false;
        scannerInstanceRef.current = null;
        if (html5QrCode && html5QrCode.isScanning) {
          html5QrCode.stop().then(() => html5QrCode?.clear()).catch(console.error);
        }
      };
    }

    return () => {
      isComponentMounted = false;
      scannerInstanceRef.current = null;
    };
  }, [isScanningQR, facingMode]);

  const handleZoomChange = async (nextZoom: number) => {
    const instance = scannerInstanceRef.current;
    if (!instance || !zoomRange) return;
    try {
      const zoom = instance.getRunningTrackCameraCapabilities?.().zoomFeature?.();
      if (zoom && zoom.isSupported()) {
        await zoom.apply(nextZoom);
        setZoomRange(prev => (prev ? { ...prev, value: nextZoom } : null));
      }
    } catch {
      // Ignore unsupported zoom step
    }
  };

  const handleToggleTorch = async () => {
    const instance = scannerInstanceRef.current;
    if (!instance || !torchSupported) return;
    try {
      const torch = instance.getRunningTrackCameraCapabilities?.().torchFeature?.();
      if (torch && torch.isSupported()) {
        const next = !torchOn;
        await torch.apply(next);
        setTorchOn(next);
      }
    } catch {
      // Ignore torch error
    }
  };

  const handleSwitchCamera = () => {
    setFacingMode(prev => (prev === 'environment' ? 'user' : 'environment'));
  };

  // Derived Scan Metrics & ETA
  const scannedPartsList = scanSession ? getSessionParts(scanSession) : [];
  const capturedFramesCount = scanSession
    ? getCapturedFramesCount(scanSession)
    : legacyProgress.current;
  const totalFramesCount = scanSession ? scanSession.totalFrames : legacyProgress.total;
  const loadedPartsCount = scanSession
    ? scannedPartsList.filter(p => p.loaded).length
    : 0;
  const totalPartsCount = scanSession ? scanSession.totalParts : 0;
  const remainingFramesCount = Math.max(0, totalFramesCount - capturedFramesCount);
  const scanEtaSeconds = scanSession && remainingFramesCount > 0
    ? Math.max(1, Math.ceil((remainingFramesCount * (scanSession.emaMsPerFrame || DEFAULT_FRAME_MS)) / 1000))
    : legacyProgress.total > 0 && remainingFramesCount > 0
      ? Math.max(1, Math.ceil((remainingFramesCount * DEFAULT_FRAME_MS) / 1000))
      : 0;
  const hasSavedPartialScan = !isScanningQR && totalFramesCount > 0 && capturedFramesCount > 0 && capturedFramesCount < totalFramesCount;
  const scanPercent = totalFramesCount > 0 ? Math.round((capturedFramesCount / totalFramesCount) * 100) : 0;

  // Derived Camera Alignment State
  const nowTs = Date.now();
  const isAlignLocked = isScanningQR && lastQrSeenAt > 0 && nowTs - lastQrSeenAt < 1100;
  const needsAlignAdjust = isScanningQR && !isAlignLocked && scanStartedAt > 0 && nowTs - Math.max(scanStartedAt, lastQrSeenAt) > 3000;

  // Derived Generator Metrics & ETA
  const currentFrame = qrFrames[chunkIdx];
  const genTotalCycleSec = qrFrames.length > 0 ? Math.max(1, Math.ceil((qrFrames.length * qrIntervalMs) / 1000)) : 0;
  const genRemainingCycleSec = qrFrames.length > 0 ? Math.max(1, Math.ceil(((qrFrames.length - chunkIdx) * qrIntervalMs) / 1000)) : 0;

  const sortedScannedParts = [...scannedPartsList].sort((a, b) => a.partIndex - b.partIndex);

  return (
    <div className="space-y-6 max-w-4xl mx-auto pb-20">
      <div className="card p-6">
        <h2 className="text-xl font-bold text-white flex items-center gap-2 mb-6">
          <RefreshCw className="w-6 h-6 text-emerald-400" />
          المزامنة والنسخ الاحتياطي
        </h2>

        <p className="text-emerald-100/70 text-sm mb-8 leading-relaxed">
          يتيح لك هذا القسم مزامنة البيانات بين الحاسوب والهاتف بسلاسة؛ حيث يتم تقسيم البيانات إلى أجزاء مستقلة لتحميل كل جزء فور اكتماله مع عرض المدة الزمنية المتوقعة وإمكانية الإيقاف المؤقت والاستئناف.
        </p>

        {msg && (
          <div className="mb-6 p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-sm flex items-center gap-2">
            <Check className="w-4 h-4 shrink-0" />
            {msg}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">

          {/* Export Section */}
          <div className="space-y-4">
            <h3 className="text-lg font-bold text-emerald-300 border-b border-emerald-500/20 pb-2">تصدير البيانات (من هذا الجهاز)</h3>

            <button
              onClick={startGeneratingQR}
              disabled={isPreparingQR}
              className="w-full flex items-center justify-center gap-3 py-3 px-4 bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-slate-900 rounded-xl transition-all font-bold text-sm shadow-[0_0_20px_rgba(16,185,129,0.3)] hover:shadow-[0_0_30px_rgba(16,185,129,0.5)]"
            >
              {isPreparingQR ? <Loader2 className="w-5 h-5 animate-spin" /> : <QrCode className="w-5 h-5" />}
              {isPreparingQR ? 'جاري تقسيم وتجهيز الرموز...' : 'توليد رمز QR (سريع ومقسّم)'}
            </button>

            {!isGeneratingQR && qrFrames.length > 0 && (
              <button
                onClick={() => {
                  setIsQRPaused(false);
                  setIsGeneratingQR(true);
                }}
                className="w-full flex items-center justify-center gap-2 py-2.5 px-4 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 rounded-xl transition-all font-medium text-sm"
              >
                <Play className="w-4 h-4" />
                استئناف عرض QR (الرمز {chunkIdx + 1} من {qrFrames.length})
              </button>
            )}

            <button
              onClick={handleExportFile}
              className="w-full flex items-center justify-center gap-3 py-3 px-4 bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-emerald-100 rounded-xl transition-all font-medium text-sm mt-4"
            >
              <Download className="w-5 h-5" />
              تنزيل كملف (JSON)
            </button>

            <button
              onClick={handleCopyText}
              className="w-full flex items-center justify-center gap-3 py-3 px-4 bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-emerald-100 rounded-xl transition-all font-medium text-sm"
            >
              {copied ? <Check className="w-5 h-5 text-emerald-400" /> : <Copy className="w-5 h-5" />}
              {copied ? 'تم النسخ!' : 'نسخ كرمز نصي (للمشاركة)'}
            </button>
          </div>

          {/* Import Section */}
          <div className="space-y-4">
            <h3 className="text-lg font-bold text-blue-300 border-b border-blue-500/20 pb-2">استيراد البيانات (إلى هذا الجهاز)</h3>

            <button
              onClick={() => setIsScanningQR(!isScanningQR)}
              className="w-full flex items-center justify-center gap-3 py-3 px-4 bg-blue-500 hover:bg-blue-400 text-slate-900 rounded-xl transition-all font-bold text-sm shadow-[0_0_20px_rgba(59,130,246,0.3)] hover:shadow-[0_0_30px_rgba(59,130,246,0.5)]"
            >
              {isScanningQR ? (
                <Pause className="w-5 h-5" />
              ) : hasSavedPartialScan ? (
                <Play className="w-5 h-5" />
              ) : (
                <Scan className="w-5 h-5" />
              )}
              {isScanningQR
                ? 'إيقاف مؤقت للمسح'
                : hasSavedPartialScan
                  ? `استئناف مسح QR (${capturedFramesCount} من ${totalFramesCount})`
                  : 'مسح رمز QR'}
            </button>

            {hasSavedPartialScan && (
              <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/30 space-y-2 text-xs text-blue-200">
                <div className="flex items-center justify-between gap-2">
                  <span>
                    تقدم محفوظ بأمان: {capturedFramesCount}/{totalFramesCount} رمز ({scanPercent}%)
                    {totalPartsCount > 0 && ` • تم تحميل وحفظ ${loadedPartsCount} من ${totalPartsCount} أجزاء`}
                  </span>
                  <button
                    onClick={clearScanProgress}
                    className="flex items-center gap-1 text-red-300 hover:text-red-200 transition-colors font-medium shrink-0"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    إلغاء والبدء من جديد
                  </button>
                </div>
                {scanEtaSeconds > 0 && (
                  <div className="flex items-center gap-1.5 text-blue-300/80">
                    <Clock className="w-3.5 h-3.5" />
                    المدة المتوقعة للاستكمال: ~{formatDuration(scanEtaSeconds)}
                  </div>
                )}
                <p className="text-[11px] text-emerald-300/80">
                  الأجزاء المكتملة والتقدم الحالي محفوظان تلقائياً ولن يضيعا حتى عند الخروج من التطبيق.
                </p>
              </div>
            )}

            <div className="relative mt-4">
              <input
                type="file"
                accept=".json"
                ref={fileInputRef}
                onChange={handleImportFile}
                className="hidden"
              />
              <button
                onClick={() => fileInputRef.current?.click()}
                className="w-full flex items-center justify-center gap-3 py-3 px-4 bg-blue-600/20 hover:bg-blue-600/30 border border-blue-500/30 text-blue-100 rounded-xl transition-all font-medium text-sm"
              >
                <Upload className="w-5 h-5" />
                رفع ملف بيانات (JSON)
              </button>
            </div>

            <div className="space-y-2 mt-4">
              <label className="text-xs text-blue-100/70 block">أو لصق الرمز النصي هنا:</label>
              <textarea
                value={pasteData}
                onChange={e => setPasteData(e.target.value)}
                rows={2}
                placeholder="ألصق الرمز هنا..."
                className="w-full bg-slate-900/50 border border-blue-500/30 rounded-xl p-3 text-sm text-blue-100 focus:outline-none focus:border-blue-500/60"
              />
              <button
                onClick={handlePasteData}
                disabled={!pasteData.trim()}
                className="w-full flex items-center justify-center gap-3 py-2 px-4 bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 disabled:hover:bg-blue-600 rounded-xl transition-all font-medium text-sm"
              >
                <Smartphone className="w-4 h-4" />
                استيراد من النص
              </button>
            </div>
          </div>
        </div>

        {/* QR Scanner Modal / Inline UI */}
        {isScanningQR && (
          <div className="mt-8 p-6 glass-card border border-blue-500/30 rounded-2xl relative overflow-hidden">
            <div className="absolute top-0 right-0 w-full h-1.5 bg-slate-800">
              <div
                className="h-full bg-blue-500 transition-all duration-300"
                style={{ width: `${scanPercent}%` }}
              />
            </div>

            <h3 className="text-lg font-bold text-center text-blue-300 mb-2">وجّه الكاميرا نحو رمز QR</h3>

            {totalFramesCount > 0 ? (
              <div className="mb-4 space-y-2 text-center">
                <div className="flex flex-wrap items-center justify-center gap-3 text-sm text-blue-200 font-bold">
                  <span>تم التقاط: {capturedFramesCount} من {totalFramesCount} رمز ({scanPercent}%)</span>
                  {totalPartsCount > 0 && (
                    <span className="text-emerald-300">
                      • الأجزاء المحملة: {loadedPartsCount} من {totalPartsCount}
                    </span>
                  )}
                </div>

                {scanEtaSeconds > 0 && (
                  <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-500/15 border border-blue-500/30 text-blue-200 text-xs font-medium">
                    <Clock className="w-3.5 h-3.5 text-blue-400" />
                    المدة الزمنية المتوقعة للاكتمال: ~{formatDuration(scanEtaSeconds)}
                  </div>
                )}

                {lastLoadedPartMsg && (
                  <div className="text-xs text-emerald-300 font-medium flex items-center justify-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {lastLoadedPartMsg}
                  </div>
                )}
              </div>
            ) : (
              <p className="text-center text-blue-200/70 text-xs mb-4">
                بمجرد التقاط أول رمز سيتم حساب المدة الزمنية المتوقعة وتحميل كل جزء فور اكتماله.
              </p>
            )}

            {/* Viewfinder with Precision QR Alignment Reticle */}
            <div className="relative mx-auto rounded-2xl overflow-hidden w-full max-w-sm bg-black border border-blue-500/30 shadow-2xl">
              <div id="qr-reader" className="w-full" style={{ minHeight: '300px' }} />

              {/* Alignment Guide Overlay (matches decoded qrbox size pixel-for-pixel) */}
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center z-10">
                <div
                  style={{ width: reticleSize, height: reticleSize }}
                  className={`relative rounded-xl transition-all duration-200 ${
                    isAlignLocked
                      ? 'shadow-[0_0_28px_rgba(16,185,129,0.45)] ring-1 ring-emerald-400/50'
                      : needsAlignAdjust
                        ? 'shadow-[0_0_20px_rgba(251,191,36,0.25)] ring-1 ring-amber-400/35'
                        : 'ring-1 ring-sky-400/25'
                  }`}
                >
                  {/* 4 Corner L-Brackets */}
                  <span className={`absolute -top-0.5 -left-0.5 w-7 h-7 border-t-[3.5px] border-l-[3.5px] rounded-tl-lg transition-colors duration-200 ${isAlignLocked ? 'border-emerald-400' : needsAlignAdjust ? 'border-amber-400' : 'border-sky-400'}`} />
                  <span className={`absolute -top-0.5 -right-0.5 w-7 h-7 border-t-[3.5px] border-r-[3.5px] rounded-tr-lg transition-colors duration-200 ${isAlignLocked ? 'border-emerald-400' : needsAlignAdjust ? 'border-amber-400' : 'border-sky-400'}`} />
                  <span className={`absolute -bottom-0.5 -left-0.5 w-7 h-7 border-b-[3.5px] border-l-[3.5px] rounded-bl-lg transition-colors duration-200 ${isAlignLocked ? 'border-emerald-400' : needsAlignAdjust ? 'border-amber-400' : 'border-sky-400'}`} />
                  <span className={`absolute -bottom-0.5 -right-0.5 w-7 h-7 border-b-[3.5px] border-r-[3.5px] rounded-br-lg transition-colors duration-200 ${isAlignLocked ? 'border-emerald-400' : needsAlignAdjust ? 'border-amber-400' : 'border-sky-400'}`} />

                  {/* 3 QR Finder-Square Corner Targets (matches QR 3-corner geometry) */}
                  <span className={`absolute top-2.5 left-2.5 w-5 h-5 rounded-sm border-2 transition-colors duration-200 ${isAlignLocked ? 'border-emerald-400/80 bg-emerald-400/15' : 'border-white/40'}`} />
                  <span className={`absolute top-2.5 right-2.5 w-5 h-5 rounded-sm border-2 transition-colors duration-200 ${isAlignLocked ? 'border-emerald-400/80 bg-emerald-400/15' : 'border-white/40'}`} />
                  <span className={`absolute bottom-2.5 left-2.5 w-5 h-5 rounded-sm border-2 transition-colors duration-200 ${isAlignLocked ? 'border-emerald-400/80 bg-emerald-400/15' : 'border-white/40'}`} />

                  {/* Center Crosshair */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-50">
                    <Crosshair className={`w-6 h-6 transition-colors duration-200 ${isAlignLocked ? 'text-emerald-400' : needsAlignAdjust ? 'text-amber-300' : 'text-sky-300'}`} />
                  </div>

                  {/* Animated Scan Beam */}
                  <div
                    className={`absolute inset-x-3 h-0.5 rounded-full animate-qr-beam ${
                      isAlignLocked
                        ? 'bg-emerald-400 shadow-[0_0_10px_#34d399]'
                        : 'bg-sky-400/80 shadow-[0_0_8px_#38bdf8]'
                    }`}
                  />
                </div>
              </div>

              {/* Live Alignment Status Badge */}
              <div className="pointer-events-none absolute bottom-2.5 inset-x-2 flex justify-center z-20">
                <div
                  className={`px-3 py-1 rounded-full text-[11px] font-bold backdrop-blur-md border transition-all duration-200 ${
                    isAlignLocked
                      ? 'bg-emerald-500/85 border-emerald-300 text-slate-950 shadow-lg'
                      : needsAlignAdjust
                        ? 'bg-amber-500/80 border-amber-300 text-slate-950'
                        : 'bg-slate-900/80 border-sky-400/40 text-sky-200'
                  }`}
                >
                  {isAlignLocked
                    ? '✓ مضبوط على QR — حافظ على ثبات الكاميرا'
                    : needsAlignAdjust
                      ? 'قرّب الكاميرا أو طابق المربعات الثلاثة مع الإطار'
                      : 'طابق مربعات زوايا رمز QR داخل الإطار'}
                </div>
              </div>
            </div>

            {/* Camera Alignment & Hardware Controls */}
            <div className="mt-3 max-w-sm mx-auto flex flex-wrap items-center justify-center gap-2">
              <button
                onClick={handleSwitchCamera}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800/80 hover:bg-slate-700 border border-slate-700 text-blue-200 text-xs transition-colors"
              >
                <SwitchCamera className="w-3.5 h-3.5" />
                تبديل الكاميرا
              </button>

              {torchSupported && (
                <button
                  onClick={handleToggleTorch}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs transition-colors ${
                    torchOn
                      ? 'bg-amber-400/20 border-amber-400/50 text-amber-200'
                      : 'bg-slate-800/80 hover:bg-slate-700 border-slate-700 text-blue-200'
                  }`}
                >
                  <Flashlight className="w-3.5 h-3.5" />
                  {torchOn ? 'إطفاء الإضاءة' : 'تشغيل الإضاءة'}
                </button>
              )}

              {zoomRange && zoomRange.max > zoomRange.min && (
                <div className="w-full flex items-center gap-2 px-3 py-1.5 rounded-xl bg-slate-900/70 border border-blue-500/20 text-xs text-blue-200">
                  <ZoomIn className="w-3.5 h-3.5 text-blue-400 shrink-0" />
                  <span className="shrink-0">تقريب ({zoomRange.value.toFixed(1)}x)</span>
                  <input
                    type="range"
                    min={zoomRange.min}
                    max={zoomRange.max}
                    step={zoomRange.step}
                    value={zoomRange.value}
                    onChange={(e) => handleZoomChange(parseFloat(e.target.value))}
                    className="w-full accent-blue-400 cursor-pointer"
                  />
                </div>
              )}
            </div>

            {/* Live Sectioned Parts Progress */}
            {sortedScannedParts.length > 0 && (
              <div className="mt-4 max-w-md mx-auto space-y-1.5">
                <p className="text-xs text-slate-400 text-center mb-2">حالة تحميل أجزاء البيانات (يُحمّل ويُحفظ كل جزء فوراً):</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {sortedScannedParts.map((part) => {
                    const partCaptured = part.loaded ? part.totalChunks : part.chunks.filter(Boolean).length;
                    return (
                      <div
                        key={part.partKey}
                        className={`px-3 py-2 rounded-xl border text-xs flex items-center justify-between gap-2 ${
                          part.loaded
                            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                            : 'bg-slate-900/60 border-blue-500/20 text-blue-200'
                        }`}
                      >
                        <span className="truncate font-medium">{getPartLabel(part.partKey)}</span>
                        {part.loaded ? (
                          <span className="flex items-center gap-1 shrink-0 font-bold">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            تم التحميل والحفظ
                          </span>
                        ) : (
                          <span className="shrink-0 text-blue-300">
                            {partCaptured}/{part.totalChunks}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-center gap-4">
              <button
                onClick={() => setIsScanningQR(false)}
                className="flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-blue-200 text-sm transition-colors"
              >
                <Pause className="w-4 h-4" />
                إيقاف مؤقت (حفظ التقدم)
              </button>
              {capturedFramesCount > 0 && (
                <button
                  onClick={clearScanProgress}
                  className="flex items-center gap-2 px-4 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-300 text-sm transition-colors"
                >
                  <RotateCcw className="w-4 h-4" />
                  إعادة البدء من الصفر
                </button>
              )}
            </div>
          </div>
        )}

        {/* QR Generator Modal / Inline UI */}
        {isGeneratingQR && currentFrame && (
          <div className="mt-8 p-6 glass-card border border-emerald-500/30 rounded-2xl text-center flex flex-col items-center relative overflow-hidden">
            <div className="absolute top-0 right-0 w-full h-1.5 bg-slate-800">
              <div
                className="h-full bg-emerald-500 transition-all duration-200"
                style={{ width: `${Math.round(((chunkIdx + 1) / qrFrames.length) * 100)}%` }}
              />
            </div>

            <h3 className="text-lg font-bold text-emerald-300 mb-1">امسح الرمز من الجهاز الآخر</h3>
            <p className="text-sm text-emerald-200/90 font-medium mb-2">
              القسم الحالي ({currentFrame.partIndex} من {currentFrame.totalParts}): {currentFrame.partLabel}
              {' '}— الرمز {currentFrame.chunkIndex} من {currentFrame.partTotalChunks}
            </p>
            <p className="text-xs text-emerald-200/70 mb-3">
              {isQRPaused
                ? `متوقف مؤقتاً عند الرمز ${chunkIdx + 1} من ${qrFrames.length}.`
                : `الإجمالي: الرمز ${chunkIdx + 1} من ${qrFrames.length}. يُحمّل كل قسم فور اكتمال مسحه.`}
            </p>

            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 text-xs mb-5">
              <Clock className="w-3.5 h-3.5 text-emerald-400" />
              المدة المتوقعة للدورة الكاملة: ~{formatDuration(genTotalCycleSec)}
              {!isQRPaused && ` (المتبقي في الدورة الحالية: ~${formatDuration(genRemainingCycleSec)})`}
            </div>

            <div className="relative p-3 bg-white rounded-2xl inline-block shadow-xl ring-4 ring-emerald-500/20">
              <span className="pointer-events-none absolute -top-1.5 -left-1.5 w-5 h-5 border-t-[3px] border-l-[3px] border-emerald-400 rounded-tl-lg" />
              <span className="pointer-events-none absolute -top-1.5 -right-1.5 w-5 h-5 border-t-[3px] border-r-[3px] border-emerald-400 rounded-tr-lg" />
              <span className="pointer-events-none absolute -bottom-1.5 -left-1.5 w-5 h-5 border-b-[3px] border-l-[3px] border-emerald-400 rounded-bl-lg" />
              <span className="pointer-events-none absolute -bottom-1.5 -right-1.5 w-5 h-5 border-b-[3px] border-r-[3px] border-emerald-400 rounded-br-lg" />
              <QRCodeSVG
                value={currentFrame.value}
                size={300}
                level="L"
                marginSize={4}
              />
            </div>

            {/* Display Speed Selector to adapt to camera capture speed */}
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2 text-xs">
              <span className="text-emerald-200/70">سرعة تبديل الرموز:</span>
              {[
                { label: 'سريع (250ms)', ms: 250 },
                { label: 'متوازن (350ms)', ms: 350 },
                { label: 'دقيق (500ms)', ms: 500 }
              ].map((opt) => (
                <button
                  key={opt.ms}
                  onClick={() => setQrIntervalMs(opt.ms)}
                  className={`px-2.5 py-1 rounded-lg border transition-colors ${
                    qrIntervalMs === opt.ms
                      ? 'bg-emerald-500 text-slate-900 border-emerald-400 font-bold'
                      : 'bg-slate-900/60 text-emerald-200/80 border-emerald-500/20 hover:border-emerald-500/40'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {genParts.length > 1 && (
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2 max-w-xl">
                {genParts.map((part) => {
                  const isActive = currentFrame.partKey === part.partKey;
                  return (
                    <button
                      key={part.partKey}
                      onClick={() => setChunkIdx(part.startFrameIndex)}
                      title="الانتقال إلى هذا القسم"
                      className={`px-2.5 py-1 rounded-lg text-xs border transition-all ${
                        isActive
                          ? 'bg-emerald-500 text-slate-900 border-emerald-400 font-bold'
                          : 'bg-slate-900/60 text-emerald-200/70 border-emerald-500/20 hover:border-emerald-500/40'
                      }`}
                    >
                      {part.label} ({part.totalChunks})
                    </button>
                  );
                })}
              </div>
            )}

            <div className="mt-6 flex flex-wrap items-center justify-center gap-4">
              <button
                onClick={() => setIsQRPaused(!isQRPaused)}
                className="flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/30 text-emerald-200 text-sm transition-colors"
              >
                {isQRPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
                {isQRPaused ? 'استئناف العرض' : 'إيقاف مؤقت'}
              </button>
              <button
                onClick={() => setIsGeneratingQR(false)}
                className="px-4 py-2 text-sm text-slate-400 hover:text-white transition-colors"
              >
                إخفاء (مع حفظ الموضع)
              </button>
            </div>
          </div>
        )}

      </div>
    </div>
  );
}
