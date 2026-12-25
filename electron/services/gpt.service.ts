import type { EpisodeReconChatRequest, ReconAssistantMessage } from '../modules/dubbing/episode-recon.service';
import type {
  AnalyzedLineResult,
  CharacterAnalysisContext,
  CharacterAnalysisItem,
  CharacterProfile,
  CombinedBatchContext,
  CombinedBatchItem,
  CombinedLineResult,
  GptUsageContext,
  SeriesCastHint,
  ShortenInputItem,
  TranslationContextWindow,
  TranslationInputItem,
  TtsOptions,
  TtsSynthesisResult,
  TtsReferenceEntry
} from '../modules/ai/ai.types';
import { LlmClientService } from '../modules/ai/llm-client.service';
import { TtsClientService } from '../modules/ai/tts-client.service';

export * from '../modules/ai/ai.types';

export class GptService {
  private usageContext: GptUsageContext = {};
  private readonly llmClient = new LlmClientService(() => this.usageContext);
  private readonly ttsClient = new TtsClientService(() => this.usageContext);

  setActiveUsageContext(ctx: GptUsageContext): void {
    this.usageContext = { ...ctx };
  }

  getActiveTtsSignature(): { isFreeModel: boolean; isOpenRouter: boolean; cacheSalt: string } {
    return this.ttsClient.getActiveTtsSignature();
  }

  getActiveTtsReferenceCapability(): ReturnType<TtsClientService['getActiveTtsReferenceCapability']> {
    return this.ttsClient.getActiveTtsReferenceCapability();
  }

  requestEpisodeReconChat(request: EpisodeReconChatRequest): Promise<ReconAssistantMessage> {
    return this.llmClient.requestEpisodeReconChat(request);
  }

  analyzeAndTranslateCombinedBatch(
    items: CombinedBatchItem[],
    context: CombinedBatchContext,
    signal?: AbortSignal
  ): Promise<CombinedLineResult[]> {
    return this.llmClient.analyzeAndTranslateCombinedBatch(items, context, signal);
  }

  translateBatch(
    items: TranslationInputItem[],
    sourceLang: string,
    targetLang: string,
    signal?: AbortSignal,
    context?: TranslationContextWindow
  ): Promise<Record<string, string>> {
    return this.llmClient.translateBatch(items, sourceLang, targetLang, signal, context);
  }

  shortenClippedBatch(
    items: ShortenInputItem[],
    targetLang: string,
    signal?: AbortSignal
  ): Promise<Record<string, string>> {
    return this.llmClient.shortenClippedBatch(items, targetLang, signal);
  }

  analyzeCharactersBatch(
    items: CharacterAnalysisItem[],
    knownCharacters: CharacterProfile[],
    signal?: AbortSignal,
    seriesCast?: SeriesCastHint[],
    ragContext?: CharacterAnalysisContext
  ): Promise<{ characters: CharacterProfile[]; lines: AnalyzedLineResult[] }> {
    return this.llmClient.analyzeCharactersBatch(items, knownCharacters, signal, seriesCast, ragContext);
  }

  synthesizeSpeech(
    text: string,
    voice: string,
    outputPath: string,
    signal?: AbortSignal,
    segmentInstructions?: string,
    referenceAudioPaths?: TtsReferenceEntry[],
    forceInstructions = false,
    options?: TtsOptions
  ): Promise<TtsSynthesisResult> {
    return this.ttsClient.synthesizeSpeech(
      text,
      voice,
      outputPath,
      signal,
      segmentInstructions,
      referenceAudioPaths,
      forceInstructions,
      options
    );
  }
}
