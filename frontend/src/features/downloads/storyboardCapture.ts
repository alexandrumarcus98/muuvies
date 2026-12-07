import {
  formatDurationLabel,
  STORYBOARD_SLICE_COUNT,
  type StoryboardFrame,
} from './queue';

export async function captureStoryboardFromVideoUrl(
  directUrl: string,
  maxPlayableRatio: number,
  signal: AbortSignal,
  onMeta: (durationSeconds: number) => void,
  onFrame: (index: number, frame: StoryboardFrame) => void,
): Promise<void> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';

  const cleanup = () => {
    video.pause();
    video.removeAttribute('src');
    video.load();
  };

  const onAbort = () => cleanup();
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }

      const timeout = window.setTimeout(() => {
        detach();
        reject(new Error('Timed out waiting for video metadata.'));
      }, 15000);

      const handleLoaded = () => {
        detach();
        resolve();
      };
      const handleErr = () => {
        detach();
        reject(new Error('Browser could not decode this video format for preview. Click Watch to play.'));
      };
      const handleAbort = () => {
        detach();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const detach = () => {
        window.clearTimeout(timeout);
        video.removeEventListener('loadedmetadata', handleLoaded);
        video.removeEventListener('error', handleErr);
        signal.removeEventListener('abort', handleAbort);
      };

      video.addEventListener('loadedmetadata', handleLoaded, { once: true });
      video.addEventListener('error', handleErr, { once: true });
      signal.addEventListener('abort', handleAbort, { once: true });
      video.src = directUrl;
      video.load();
    });

    if (signal.aborted) return;
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    if (duration <= 0) {
      throw new Error('Video duration unavailable yet for preview.');
    }
    onMeta(duration);

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable.');
    }

    const spanDuration = Math.max(1, duration * Math.max(0.08, Math.min(1, maxPlayableRatio)));
    const sliceTimes = Array.from({ length: STORYBOARD_SLICE_COUNT }, (_, idx) => {
      const ratio = (idx + 0.5) / STORYBOARD_SLICE_COUNT;
      return Math.min(Math.max(0.25, spanDuration - 0.5), Math.max(0.25, spanDuration * ratio));
    });

    for (let idx = 0; idx < sliceTimes.length; idx += 1) {
      if (signal.aborted) return;
      const targetTime = sliceTimes[idx];
      await new Promise<void>((resolve, reject) => {
        const seekTimeout = window.setTimeout(() => {
          detach();
          reject(new Error('Preview seek timed out while loading video chunks.'));
        }, 7000);

        const handleSeeked = () => {
          window.requestAnimationFrame(() => {
            detach();
            resolve();
          });
        };
        const handleErr = () => {
          detach();
          reject(new Error('Could not decode frame at this timestamp.'));
        };
        const handleAbort = () => {
          detach();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const detach = () => {
          window.clearTimeout(seekTimeout);
          video.removeEventListener('seeked', handleSeeked);
          video.removeEventListener('error', handleErr);
          signal.removeEventListener('abort', handleAbort);
        };

        video.addEventListener('seeked', handleSeeked, { once: true });
        video.addEventListener('error', handleErr, { once: true });
        signal.addEventListener('abort', handleAbort, { once: true });
        video.currentTime = targetTime;
      });

      if (signal.aborted) return;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        const targetW = Math.min(480, video.videoWidth);
        const targetH = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * targetW));
        canvas.width = targetW;
        canvas.height = targetH;
        ctx.drawImage(video, 0, 0, targetW, targetH);
        const url = canvas.toDataURL('image/jpeg', 0.78);
        onFrame(idx, {
          url,
          timeSeconds: targetTime,
          label: formatDurationLabel(targetTime),
        });
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    cleanup();
  }
}
