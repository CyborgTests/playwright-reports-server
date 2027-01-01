import type {
  LLMMultimodalMode,
  LLMProviderType,
  LlmConcurrencyGroup,
} from '@playwright-reports/shared';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  baseUrlForProvider,
  type FormState,
  MULTIMODAL_MODES,
  PROVIDERS,
  providerOption,
  TASK_TEMP_DEFAULTS,
} from './llm-model-form';
import { ModelIdInput } from './ModelIdInput';

const NONE_GROUP = '__none__';

export function LLMModelFormDialog({
  open,
  onOpenChange,
  editingId,
  form,
  setForm,
  saving,
  onSubmit,
  groups,
  onAddMoreFromProvider,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingId: string | null;
  form: FormState;
  setForm: (next: FormState) => void;
  saving: boolean;
  onSubmit: () => void;
  groups: LlmConcurrencyGroup[];
  onAddMoreFromProvider?: () => void;
}>) {
  const selectedGroup = groups.find((g) => g.id === form.concurrencyGroupId) ?? null;
  const provider = providerOption(form.provider);
  // A typed key wins; when editing without one, the server uses the stored key.
  let discoverBody: Record<string, unknown> | null = null;
  if (form.apiKey && form.baseUrl) {
    discoverBody = { provider: form.provider, baseUrl: form.baseUrl, apiKey: form.apiKey };
  } else if (editingId) {
    discoverBody = { modelId: editingId };
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 pr-6">
            <DialogTitle>{editingId ? 'Edit model' : 'Add model'}</DialogTitle>
            {editingId && onAddMoreFromProvider && form.provider !== 'bedrock' && (
              <Button size="sm" onClick={onAddMoreFromProvider} disabled={saving}>
                Add more models from this provider
              </Button>
            )}
          </div>
          <DialogDescription>
            New models start as drafts. Test the connection, enable, then set as primary.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <div className="space-y-1">
            <Label htmlFor="lm-label">Label</Label>
            <Input
              id="lm-label"
              value={form.label}
              onChange={(e) => setForm({ ...form, label: e.target.value })}
              placeholder="e.g. Claude Opus - primary"
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor="lm-provider">Provider</Label>
              <Select
                value={form.provider}
                onValueChange={(v) => {
                  const next = v as LLMProviderType;
                  setForm({
                    ...form,
                    provider: next,
                    baseUrl: baseUrlForProvider(form.baseUrl, form.provider, next),
                    apiKey: next === 'bedrock' || form.provider === 'bedrock' ? '' : form.apiKey,
                  });
                }}
              >
                <SelectTrigger id="lm-provider">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PROVIDERS.map((p) => (
                    <SelectItem key={p.key} value={p.key}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="lm-model">Model</Label>
              {form.provider === 'bedrock' ? (
                <Input
                  id="lm-model"
                  value={form.model}
                  onChange={(e) => setForm({ ...form, model: e.target.value })}
                  placeholder="openai.gpt-oss-20b-1:0"
                />
              ) : (
                <ModelIdInput
                  id="lm-model"
                  value={form.model}
                  onChange={(model) => setForm({ ...form, model })}
                  discoverBody={discoverBody}
                />
              )}
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="lm-base-url">Base URL</Label>
            <Input
              id="lm-base-url"
              value={form.baseUrl}
              onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
              placeholder={provider.baseUrlPlaceholder}
            />
            {provider.hint && <p className="text-xs text-muted-foreground">{provider.hint}</p>}
          </div>
          <div className="space-y-1">
            <Label htmlFor="lm-key">
              API key {editingId && '(leave blank to keep the key for the same provider)'}
            </Label>
            <Input
              id="lm-key"
              type="password"
              value={form.apiKey}
              onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
              placeholder={editingId ? '••••••••' : provider.keyPlaceholder}
            />
            <p className="text-xs text-muted-foreground">Stored encrypted at rest.</p>
          </div>
          <div className="space-y-1">
            <Label htmlFor="lm-group">Concurrency group</Label>
            <Select
              value={form.concurrencyGroupId ?? NONE_GROUP}
              onValueChange={(v) =>
                setForm({ ...form, concurrencyGroupId: v === NONE_GROUP ? null : v })
              }
            >
              <SelectTrigger id="lm-group">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE_GROUP}>None</SelectItem>
                {groups.map((g) => (
                  <SelectItem key={g.id} value={g.id}>
                    {g.name} (limit {g.concurrencyLimit})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Group models that share rate limit or GPU.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="space-y-1">
              <Label htmlFor="lm-parallel">Parallel requests</Label>
              <Input
                id="lm-parallel"
                type="number"
                min={1}
                max={10}
                value={form.parallelRequests}
                onChange={(e) =>
                  setForm({
                    ...form,
                    parallelRequests: Math.min(
                      10,
                      Math.max(1, Number.parseInt(e.target.value, 10) || 1)
                    ),
                  })
                }
              />
              {selectedGroup && (
                <p className="text-xs text-muted-foreground">
                  Up to {Math.min(form.parallelRequests, selectedGroup.concurrencyLimit)} at once,
                  and only while group {selectedGroup.name} has one of its{' '}
                  {selectedGroup.concurrencyLimit} slots free.
                </p>
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor="lm-maxtok">Max output tokens</Label>
              <Input
                id="lm-maxtok"
                type="number"
                min={1}
                value={form.maxTokens}
                onChange={(e) => setForm({ ...form, maxTokens: e.target.value })}
                placeholder="default"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="lm-ctx">Context window</Label>
              <Input
                id="lm-ctx"
                type="number"
                min={1}
                value={form.contextWindow}
                onChange={(e) => setForm({ ...form, contextWindow: e.target.value })}
                placeholder="auto"
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="space-y-1">
              <Label htmlFor="lm-mm">Multimodal mode</Label>
              <Select
                value={form.multimodalMode}
                onValueChange={(v) => setForm({ ...form, multimodalMode: v as LLMMultimodalMode })}
              >
                <SelectTrigger id="lm-mm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MULTIMODAL_MODES.map((mode) => (
                    <SelectItem key={mode} value={mode}>
                      {mode}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="lm-incost">Input cost ($/1M tok)</Label>
              <Input
                id="lm-incost"
                type="number"
                min={0}
                step="0.01"
                value={form.inputCostPerMTok}
                onChange={(e) => setForm({ ...form, inputCostPerMTok: e.target.value })}
                placeholder="optional"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="lm-outcost">Output cost ($/1M tok)</Label>
              <Input
                id="lm-outcost"
                type="number"
                min={0}
                step="0.01"
                value={form.outputCostPerMTok}
                onChange={(e) => setForm({ ...form, outputCostPerMTok: e.target.value })}
                placeholder="optional"
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Reference only - used for cost estimates, never sent with requests.
          </p>

          <div className="space-y-1 border-t pt-2">
            <Label className="text-sm font-medium">Temperature per task (0–2)</Label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div className="space-y-1">
                <Label htmlFor="lm-temp-test" className="text-xs text-muted-foreground">
                  Test analysis
                </Label>
                <Input
                  id="lm-temp-test"
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  value={form.testAnalysisTemperature}
                  onChange={(e) => setForm({ ...form, testAnalysisTemperature: e.target.value })}
                  placeholder={String(TASK_TEMP_DEFAULTS.testAnalysisTemperature)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="lm-temp-report" className="text-xs text-muted-foreground">
                  Report summary
                </Label>
                <Input
                  id="lm-temp-report"
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  value={form.reportSummaryTemperature}
                  onChange={(e) => setForm({ ...form, reportSummaryTemperature: e.target.value })}
                  placeholder={String(TASK_TEMP_DEFAULTS.reportSummaryTemperature)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="lm-temp-project" className="text-xs text-muted-foreground">
                  Project summary
                </Label>
                <Input
                  id="lm-temp-project"
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  value={form.projectSummaryTemperature}
                  onChange={(e) => setForm({ ...form, projectSummaryTemperature: e.target.value })}
                  placeholder={String(TASK_TEMP_DEFAULTS.projectSummaryTemperature)}
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              Applied when primary. Blank uses the server default.
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={onSubmit} disabled={saving}>
            {saving ? 'Saving…' : editingId ? 'Save' : 'Create'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
