/**
 * A file on its way to a chat. It is a path rather than bytes: the transcript and
 * the tool result carry the reference, and the surface reads the file when it
 * sends it — inlining megabytes of base64 would make every delivery cost more
 * than the model call that produced it.
 */
export interface OutgoingFile {
    path: string;
    /** The filename a chat shows. The basename, so a directory tree is not leaked as a name. */
    name: string;
    /** Decided by extension; decides photo versus document on the surfaces that care. */
    mimeType: string;
    /** An optional line to ride with this file. */
    caption?: string;
}
/**
 * A delivery a routine made on its own: not a turn anyone asked for in the chat it
 * lands in. The name travels here rather than as the first line of the text, so a
 * surface that can draw a head does not say it twice, and one that can only draw
 * words still signs the answer — see `deliveryText`.
 */
export interface RoutineDelivery {
    /** The routine's name, as it signs itself in the chat. */
    name: string;
    /** When it landed, in ms — the instant the transcript keeps as the message's own. */
    at: number;
    /** The run ended in a failure: the text is what went wrong, not an answer. */
    failed?: boolean;
}
/**
 * One thing a routine — or any turn with a chat behind it — hands to a surface
 * with no turn of its own. Text and files travel together so a caption and the
 * picture it describes arrive as one message.
 */
export interface OutgoingMessage {
    text?: string;
    files?: OutgoingFile[];
    /** Set when a routine made this delivery; absent on every other. */
    routine?: RoutineDelivery;
}
/**
 * The words a surface that draws no head can send: the routine's name above its
 * answer, or the failure said plainly. One function, so the gateways that can only
 * render text cannot sign the same delivery differently.
 */
export declare function deliveryText(message: OutgoingMessage): string;
/**
 * The most a delivery may carry. Telegram's bot upload caps at 50 MB, the
 * smallest ceiling among the surfaces; a surface with a lower one of its own
 * reports it when the API refuses the file.
 */
export declare const MAX_OUTGOING_BYTES: number;
export { isAudio, isImage, isVideo } from './media-kinds.js';
export declare function mimeFor(path: string): string;
/**
 * Telegram takes only PNG and JPEG as a photo; a GIF or a PDF sent as a picture
 * is refused, so anything else goes as a document — which is a download rather
 * than a preview, but it arrives.
 */
export declare function isTelegramPhoto(mimeType: string): boolean;
/**
 * Turns a path the model named into a file a surface can send, or throws with the
 * reason said plainly — the model reads it and can try again with another path.
 */
export declare function describeOutgoing(path: string, caption?: string): OutgoingFile;
