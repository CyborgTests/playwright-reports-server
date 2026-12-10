import {
  formatBytes,
  type ServerDataInfo,
  STORAGE_GUARD_MIN_FREE_PERCENT,
  STORAGE_TYPES,
  type StorageGuardConfig,
  type TraceCleanupResult,
} from '@playwright-reports/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { useConfig } from '@/hooks/useConfig';
import useMutation from '@/hooks/useMutation';
import useQuery from '@/hooks/useQuery';
import { invalidateCache } from '@/lib/query-cache';
import { cn } from '@/lib/utils';

interface StorageGuardSettingsProps {
  /** What "Clean up now" aims for. */
  saved: StorageGuardConfig;
  draft: StorageGuardConfig;
  isEditing: boolean;
  onChange: (patch: Partial<StorageGuardConfig>) => void;
}

type CleanupNowResponse = { success: boolean; result: TraceCleanupResult };

const THRESHOLD_ERROR = `Enter a whole number from ${STORAGE_GUARD_MIN_FREE_PERCENT.min} to ${STORAGE_GUARD_MIN_FREE_PERCENT.max}`;

function parsePercent(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number.parseInt(text, 10);
  return value >= STORAGE_GUARD_MIN_FREE_PERCENT.min && value <= STORAGE_GUARD_MIN_FREE_PERCENT.max
    ? value
    : null;
}

function describeSpace(bytes: number, totalBytes: number): string {
  const share = totalBytes > 0 ? ((bytes / totalBytes) * 100).toFixed(1) : '0.0';
  return `${formatBytes(bytes)} of ${formatBytes(totalBytes)} (${share}%) free`;
}

export default function StorageGuardSettings({
  saved,
  draft,
  isEditing,
  onChange,
}: Readonly<StorageGuardSettingsProps>) {
  const queryClient = useQueryClient();
  const { data: config } = useConfig();
  const { data: serverInfo } = useQuery<ServerDataInfo>('/api/info');
  const [percentText, setPercentText] = useState(String(draft.minFreePercent));
  const [confirming, setConfirming] = useState(false);

  // Leaving edit mode reloads the draft (saved or cancelled) - follow it.
  useEffect(() => {
    if (!isEditing) setPercentText(String(draft.minFreePercent));
  }, [draft.minFreePercent, isEditing]);

  const cleanup = useMutation<CleanupNowResponse, { minFreePercent: number }>(
    '/api/config/cleanup-now',
    {
      onSuccess: ({ result }) => {
        setConfirming(false);
        invalidateCache(queryClient, {
          queryKeys: ['/api/info'],
          predicate: '/api/report',
        });

        const free = describeSpace(result.freeAfterBytes, result.totalBytes);
        const count = result.removed.length;
        if (count > 0) {
          toast.success(
            `Removed traces from ${count} ${count === 1 ? 'report' : 'reports'}, freed ${formatBytes(result.freedBytes)}. ${free}.`
          );
        } else if (result.exhausted) {
          toast.warning(
            `No traces left to remove. ${free}, still below the ${saved.minFreePercent}% target.`
          );
        } else {
          toast.info(`Nothing to clean. ${free}, above the ${saved.minFreePercent}% target.`);
        }
      },
    }
  );

  const freeBytes = serverInfo?.availableBytes ?? null;
  const totalBytes = serverInfo?.totalBytes ?? null;
  const freeShare =
    freeBytes !== null && totalBytes !== null && totalBytes > 0 ? freeBytes / totalBytes : null;
  const belowThreshold = freeShare !== null && freeShare * 100 < saved.minFreePercent;
  const percent = parsePercent(percentText);

  if ((config?.dataStorage ?? STORAGE_TYPES.FILESYSTEM) !== STORAGE_TYPES.FILESYSTEM) {
    return (
      <p className="rounded-md bg-muted/50 px-3 py-2 text-sm">
        The storage guard keeps a share of the data volume free by removing old traces. It works
        with local disk storage only.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <Label htmlFor="storage-guard-enabled" className="cursor-pointer">
            Free space automatically
          </Label>
          <p className="text-xs text-muted-foreground">
            Keeps a share of the data volume free by removing traces from the oldest reports: before
            an upload that would not fit, and after a write that crosses the line. Reports, stats,
            videos and screenshots stay.
          </p>
        </div>
        <Switch
          id="storage-guard-enabled"
          disabled={!isEditing}
          checked={draft.enabled}
          onCheckedChange={(enabled) => onChange({ enabled })}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Label htmlFor="storage-guard-min-free">Keep free</Label>
        <Input
          id="storage-guard-min-free"
          aria-invalid={percent === null}
          className="w-20 font-mono"
          disabled={!isEditing}
          inputMode="numeric"
          value={percentText}
          onBlur={() => {
            // Drop invalid text once the field is left; the draft only ever holds a valid value.
            if (percent === null) setPercentText(String(draft.minFreePercent));
          }}
          onChange={(event) => {
            setPercentText(event.target.value);
            const value = parsePercent(event.target.value);
            if (value !== null) onChange({ minFreePercent: value });
          }}
        />
        <span className="text-xs text-muted-foreground">% of the volume</span>

        <Button
          className="ml-auto"
          disabled={isEditing || cleanup.isPending}
          size="sm"
          variant="outline"
          onClick={() => setConfirming(true)}
        >
          Clean up now
        </Button>
      </div>
      {percent === null && <p className="text-xs text-danger">{THRESHOLD_ERROR}</p>}

      {freeShare !== null && freeBytes !== null && totalBytes !== null && (
        <div className="space-y-1.5">
          {/* Used | free. The tick is the threshold: free space should stay to the right of it. */}
          <div
            aria-label={`Data volume: ${describeSpace(freeBytes, totalBytes)}`}
            className="relative h-2 w-full overflow-hidden rounded-full bg-muted"
            role="img"
          >
            <div
              className="absolute inset-y-0 left-0 bg-primary"
              style={{ width: `${(1 - freeShare) * 100}%` }}
            />
            {belowThreshold && (
              <div
                className="absolute inset-y-0 right-0 bg-warning"
                style={{ left: `${(1 - freeShare) * 100}%` }}
              />
            )}
            <div
              className="absolute inset-y-0 w-px bg-foreground/50"
              style={{ left: `${100 - saved.minFreePercent}%` }}
            />
          </div>
          <p className={cn('text-xs', belowThreshold ? 'text-warning' : 'text-muted-foreground')}>
            {describeSpace(freeBytes, totalBytes)}
            {belowThreshold && ` - below the ${saved.minFreePercent}% threshold`}
          </p>
        </div>
      )}

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove traces now?</DialogTitle>
            <DialogDescription>
              Traces are removed from the oldest reports until {saved.minFreePercent}% of the data
              volume is free. Reports, their stats, videos and screenshots stay. This can't be
              undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              disabled={cleanup.isPending}
              variant="destructive"
              onClick={() => cleanup.mutate({ body: { minFreePercent: saved.minFreePercent } })}
            >
              {cleanup.isPending && <Spinner className="mr-2 h-4 w-4" />}
              Remove traces
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
