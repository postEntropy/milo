import type { Provider } from './providers/types.js';
/** One card the welcome screen may draw from a generated idea. */
export interface Idea {
    title: string;
    prompt: string;
    /**
     * The SF Symbol the card wears, when the model named one. Only the phone draws it —
     * the browser keeps its own fixed set — so the field is optional, and its absence
     * costs nothing.
     */
    symbol?: string;
}
export interface IdeaInput {
    provider: Provider;
    model: string;
    /** What Milo keeps about the person, newest first. */
    notes: string[];
    /** The most recent sessions that spoke, newest first. */
    sessions: {
        title?: string;
        preview?: string;
        recap?: string;
    }[];
    signal?: AbortSignal;
    timeoutMs?: number;
}
/**
 * Up to four ideas for the home, as a model reads them from what Milo knows: []
 * when there is nothing worth offering, and [] on any failure.
 *
 * The one-shot counterpart of `deriveFacts`, and it fails the same quiet way. It
 * runs behind a screen that is already drawn, so a slow, refused or broken call
 * costs the standing four nothing.
 */
export declare function deriveIdeas(input: IdeaInput): Promise<Idea[]>;
