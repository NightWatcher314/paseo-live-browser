import { createElement, useEffect, useRef } from 'react';
import { Image, Platform } from 'react-native';

export type FrameCanvasProps = {
  frameId: string;
  dataUrl: string;
  accessibilityLabel: string;
  testID?: string;
  onLoad?: () => void;
  onError?: () => void;
};

type WebCanvas = {
  width: number;
  height: number;
  getContext(type: '2d'): { drawImage(source: unknown, dx: number, dy: number, dw?: number, dh?: number): void } | null;
};

/**
 * Zero-flicker frame surface:
 * - On Web / Electron desktop: reuses a single persistent <canvas> and draws each incoming WebP/JPEG frame
 *   via createImageBitmap (with Image fallback), eliminating 20+ FPS DOM <img> churn and GC spikes.
 * - On native iOS/Android: falls back to React Native <Image fadeDuration={0} />.
 */
export function FrameCanvas({ frameId, dataUrl, accessibilityLabel, testID, onLoad, onError }: FrameCanvasProps) {
  const canvasRef = useRef<WebCanvas | null>(null);
  const latestRef = useRef<string>('');
  const onLoadRef = useRef(onLoad);
  const onErrorRef = useRef(onError);
  onLoadRef.current = onLoad;
  onErrorRef.current = onError;

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    latestRef.current = frameId;
    let cancelled = false;
    const drawBitmap = async () => {
      try {
        const g = globalThis as unknown as {
          createImageBitmap?: (blob: Blob) => Promise<{ width: number; height: number; close?: () => void }>;
          Image?: new () => { onload: (() => void) | null; onerror: (() => void) | null; src: string; naturalWidth: number; naturalHeight: number };
        };
        if (typeof g.createImageBitmap === 'function' && typeof fetch === 'function') {
          const blob = await fetch(dataUrl).then((res) => res.blob());
          if (cancelled || latestRef.current !== frameId) return;
          const bitmap = await g.createImageBitmap(blob);
          if (cancelled || latestRef.current !== frameId) { bitmap.close?.(); return; }
          const canvas = canvasRef.current;
          if (canvas) {
            if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
            if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
            canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
          }
          bitmap.close?.();
          if (!cancelled && latestRef.current === frameId) onLoadRef.current?.();
          return;
        }
        if (typeof g.Image === 'function') {
          const img = new g.Image();
          img.onload = () => {
            if (cancelled || latestRef.current !== frameId) return;
            const canvas = canvasRef.current;
            if (canvas && img.naturalWidth > 0 && img.naturalHeight > 0) {
              if (canvas.width !== img.naturalWidth) canvas.width = img.naturalWidth;
              if (canvas.height !== img.naturalHeight) canvas.height = img.naturalHeight;
              canvas.getContext('2d')?.drawImage(img, 0, 0);
            }
            onLoadRef.current?.();
          };
          img.onerror = () => { if (!cancelled && latestRef.current === frameId) onErrorRef.current?.(); };
          img.src = dataUrl;
          return;
        }
      } catch {
        if (!cancelled && latestRef.current === frameId) onErrorRef.current?.();
      }
    };
    void drawBitmap();
    return () => { cancelled = true; };
  }, [frameId, dataUrl]);

  if (Platform.OS !== 'web') {
    return (
      <Image
        key={frameId}
        fadeDuration={0}
        testID={testID}
        accessibilityLabel={accessibilityLabel}
        source={{ uri: dataUrl }}
        resizeMode="contain"
        style={{ position: 'absolute', left: 0, top: 0, width: '100%', height: '100%' }}
        onLoad={onLoad}
        onError={onError}
      />
    );
  }

  return createElement('canvas', {
    ref: canvasRef,
    'data-testid': testID,
    'aria-label': accessibilityLabel,
    role: 'img',
    style: {
      position: 'absolute',
      left: 0,
      top: 0,
      width: '100%',
      height: '100%',
      display: 'block',
      pointerEvents: 'none',
    },
  });
}
