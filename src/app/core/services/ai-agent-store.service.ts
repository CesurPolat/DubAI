import { Injectable, inject, signal } from '@angular/core';
import { ElectronBridgeService } from './electron-bridge.service';
import { SeriesBrainStoreService } from './series-brain-store.service';
import { WorkspaceStoreService } from './workspace-store.service';
import type {
  AgentProposedTranslationEdit,
  AgentSubtitleSnippet,
  AgentToolStep
} from '../../../../electron/services/ai-agent.service';

export interface AgentChatEdit extends AgentProposedTranslationEdit {
  applied?: boolean;
}

export interface AgentChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  steps?: AgentToolStep[];
  seriesUpdated?: boolean;
  proposedEdits?: AgentChatEdit[];
}

function makeMsgId(): string {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

@Injectable({
  providedIn: 'root'
})
export class AiAgentStoreService {
  private readonly bridge = inject(ElectronBridgeService);
  private readonly seriesBrain = inject(SeriesBrainStoreService);
  private readonly workspace = inject(WorkspaceStoreService);

  readonly isOpen = signal<boolean>(false);
  readonly messages = signal<AgentChatMessage[]>([]);
  readonly running = signal<boolean>(false);
  readonly liveStatus = signal<string>('');
  readonly liveSteps = signal<AgentToolStep[]>([]);
  readonly errorMessage = signal<string>('');

  constructor() {
    this.bridge.onAgentEvent((evt) => {
      if (evt.type === 'status' && evt.message) {
        this.liveStatus.set(evt.message);
      } else if (evt.type === 'step' && evt.step) {
        const incoming = evt.step;
        this.liveSteps.update((list) => {
          const idx = list.findIndex((s) => s.id === incoming.id);
          if (idx >= 0) {
            const copy = [...list];
            copy[idx] = incoming;
            return copy;
          }
          return [...list, incoming];
        });
      }
    });
  }

  toggle(): void {
    this.isOpen.update((v) => !v);
  }

  open(): void {
    this.isOpen.set(true);
  }

  close(): void {
    this.isOpen.set(false);
  }

  clearChat(): void {
    if (this.running()) return;
    this.messages.set([]);
    this.errorMessage.set('');
    this.liveSteps.set([]);
    this.liveStatus.set('');
  }

  getActiveSeriesContext(): { id: string; name: string } | null {
    const activeBrain = this.seriesBrain.activeSeries();
    if (activeBrain) return { id: activeBrain.id, name: activeBrain.name };
    const projectSeriesId = this.workspace.activeProject().seriesId;
    if (projectSeriesId) {
      const found = this.seriesBrain.seriesList().find((s) => s.id === projectSeriesId);
      if (found) return { id: found.id, name: found.name };
    }
    return null;
  }

  getActiveProjectSubtitleCount(): number {
    return this.workspace.activeProject().segments.length;
  }

  async openWithPrompt(prompt: string): Promise<void> {
    this.open();
    await this.sendMessage(prompt);
  }

  async cancel(): Promise<void> {
    if (!this.running()) return;
    await this.bridge.agentCancel();
    this.liveStatus.set('İptal ediliyor...');
  }

  async sendMessage(rawText: string): Promise<void> {
    const text = rawText.trim();
    if (!text || this.running()) return;

    this.errorMessage.set('');
    const userMsg: AgentChatMessage = {
      id: makeMsgId(),
      role: 'user',
      content: text,
      timestamp: Date.now()
    };
    this.messages.update((list) => [...list, userMsg]);
    this.running.set(true);
    this.liveSteps.set([]);
    this.liveStatus.set('Ajan başlatılıyor...');

    try {
      const seriesCtx = this.getActiveSeriesContext();
      const project = this.workspace.activeProject();
      const subtitles: AgentSubtitleSnippet[] = project.segments.map((s, idx) => ({
        id: s.id,
        index: idx + 1,
        speaker: s.speaker,
        originalText: s.originalText,
        translatedText: s.translatedText
      }));

      const history = this.messages().map((m) => ({
        role: m.role,
        content: m.content
      }));

      const res = await this.bridge.agentRun({
        messages: history,
        seriesId: seriesCtx?.id || null,
        projectName: project.name,
        sourceLang: project.sourceLang,
        targetLang: project.targetLang,
        subtitles
      });

      const assistantMsg: AgentChatMessage = {
        id: makeMsgId(),
        role: 'assistant',
        content: res.reply,
        timestamp: Date.now(),
        steps: res.steps,
        seriesUpdated: res.seriesUpdated,
        proposedEdits: (res.proposedEdits || []).map((e) => ({ ...e, applied: false }))
      };
      this.messages.update((list) => [...list, assistantMsg]);

      if (res.seriesUpdated && res.updatedSeriesId) {
        await this.seriesBrain.refreshList(false);
        if (this.seriesBrain.activeSeries()?.id === res.updatedSeriesId) {
          await this.seriesBrain.selectSeries(res.updatedSeriesId);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errorMessage.set(msg);
    } finally {
      this.running.set(false);
      this.liveStatus.set('');
      this.liveSteps.set([]);
    }
  }

  applyEdit(messageId: string, segmentId: string): void {
    const msg = this.messages().find((m) => m.id === messageId);
    const edit = msg?.proposedEdits?.find((e) => e.segmentId === segmentId);
    if (!edit || edit.applied) return;

    this.workspace.updateSegment(edit.segmentId, {
      translatedText: edit.newText,
      status: 'translated'
    });

    this.messages.update((list) =>
      list.map((m) => {
        if (m.id !== messageId || !m.proposedEdits) return m;
        return {
          ...m,
          proposedEdits: m.proposedEdits.map((e) =>
            e.segmentId === segmentId ? { ...e, applied: true } : e
          )
        };
      })
    );
  }

  applyAllEdits(messageId: string): void {
    const msg = this.messages().find((m) => m.id === messageId);
    const pending = (msg?.proposedEdits || []).filter((e) => !e.applied);
    if (pending.length === 0) return;

    for (const edit of pending) {
      this.workspace.updateSegment(edit.segmentId, {
        translatedText: edit.newText,
        status: 'translated'
      });
    }

    this.messages.update((list) =>
      list.map((m) => {
        if (m.id !== messageId || !m.proposedEdits) return m;
        return {
          ...m,
          proposedEdits: m.proposedEdits.map((e) => ({ ...e, applied: true }))
        };
      })
    );
  }
}
