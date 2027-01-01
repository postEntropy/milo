/**
 * The generated interface: the widget a turn draws beside its prose, written as a
 * fenced block inside the answer and lifted out of the stream before any surface
 * sees it.
 *
 * A tree of primitives, not code. The model writes data — boxes, tables, a
 * slider and the arithmetic over it — and the surface draws that data with its
 * own components. There is no expression language to run and nothing to sandbox:
 * the model can describe an interface, never a program.
 *
 * The catalog is deliberately small and bound to the app's own tokens (sizes,
 * spacing steps), so a generated interface looks like the rest of the product
 * rather than like a web page dropped into it. Anything outside the catalog is
 * refused by the schema and reported back, the way an unknown property is.
 */
/** The heading sizes a `title` may ask for — the app's own type scale. */
export declare const GENUI_TITLE_SIZES: readonly ['sm', 'md', 'lg', 'xl'];
/** The spacing steps a `box` may use — the 4px scale the interface is built on. */
export declare const GENUI_SCALES: readonly [1, 2, 3, 4];
/** The tone a status mark takes: a state, never decoration. */
export declare const GENUI_TONES: readonly ['neutral', 'ok', 'warn', 'danger'];
export type GenUiTitleSize = (typeof GENUI_TITLE_SIZES)[number];
export type GenUiScale = (typeof GENUI_SCALES)[number];
export type GenUiTone = (typeof GENUI_TONES)[number];
/** A layout container: a row or a column of other nodes. */
export interface GenUiBox {
    kind: 'box';
    direction?: 'row' | 'column';
    gap?: GenUiScale;
    padding?: GenUiScale;
    /** Where the children sit across the box's axis. */
    align?: 'start' | 'center' | 'end' | 'stretch';
    /** Let a row break onto another line instead of overflowing. */
    wrap?: boolean;
    children: GenUiNode[];
}
/** A named group that gives related controls and content a semantic boundary. */
export interface GenUiSection {
    kind: 'section';
    title: string;
    description?: string;
    children: GenUiNode[];
}
/** A short history of dated events, distinct from instructions in `steps`. */
export interface GenUiTimeline {
    kind: 'timeline';
    entries: {
        when: string;
        title: string;
        detail?: string;
        tone?: GenUiTone;
    }[];
}
/** A single selection presented as filled cards. */
export interface GenUiChoiceCards {
    kind: 'choice-cards';
    id: string;
    label: string;
    options: {
        value: string;
        title: string;
        detail?: string;
    }[];
    value?: string;
}
/** A short text answer, optionally required when its containing form is sent. */
export interface GenUiTextInput {
    kind: 'text-input';
    id: string;
    label: string;
    value?: string;
    placeholder?: string;
    multiline?: boolean;
    required?: boolean;
    maxLength?: number;
}
/** A group of fields with one validated submit action. */
export interface GenUiForm {
    kind: 'form';
    children: GenUiNode[];
    submit: {
        label: string;
        send: string;
    };
}
/** A heading. */
export interface GenUiTitle {
    kind: 'title';
    text: string;
    size?: GenUiTitleSize;
}
/** A paragraph. `{id}` interpolates an input's current value. */
export interface GenUiText {
    kind: 'text';
    text: string;
}
/** A hairline between two parts of a widget. */
export interface GenUiDivider {
    kind: 'divider';
}
/** One thing the person must not miss, in the tone that says why. */
export interface GenUiCallout {
    kind: 'callout';
    tone?: 'info' | GenUiTone;
    title?: string;
    text: string;
}
/** A short state mark: a word in a tone, not a sentence. */
export interface GenUiBadge {
    kind: 'badge';
    label: string;
    tone?: GenUiTone;
}
/** One line or one set of bars: the values are literal, never computed. */
export interface GenUiChartSeries {
    label?: string;
    values: number[];
}
/** A series worth seeing as a shape rather than reading as a row of numbers. */
export interface GenUiChart {
    kind: 'chart';
    type: 'line' | 'bar' | 'area';
    labels: string[];
    series: GenUiChartSeries[];
    height?: 'sm' | 'md' | 'lg';
    prefix?: string;
    suffix?: string;
    decimals?: number;
}
/**
 * A number derived from the inputs, recomputed as they move. `formula` is
 * arithmetic over input ids (`seats * 29`), evaluated by the surface — never by
 * the model and never with `eval`. `delta` is a second formula shown as the
 * figure's change, and `trend` is a sparkline of literal values under it.
 */
export interface GenUiStat {
    kind: 'stat';
    label: string;
    formula: string;
    prefix?: string;
    suffix?: string;
    decimals?: number;
    delta?: string;
    deltaSuffix?: string;
    deltaTone?: 'good' | 'bad' | 'neutral';
    trend?: number[];
}
/** One figure against a target, filled as far as it has got. */
export interface GenUiProgress {
    kind: 'progress';
    label?: string;
    formula: string;
    max?: number;
    suffix?: string;
    tone?: GenUiTone;
}
/** A table: fixed columns, one row per inner array. */
export interface GenUiTable {
    kind: 'table';
    columns: string[];
    rows: string[][];
    /** Per-column alignment; a numeric column is end-aligned without asking. */
    align?: ('start' | 'end')[];
}
/** A bulleted list. */
export interface GenUiList {
    kind: 'list';
    items: string[];
}
/** A slider the person drags; its value is available to `stat` and `text`. */
export interface GenUiSlider {
    kind: 'slider';
    id: string;
    label: string;
    min: number;
    max: number;
    step?: number;
    value: number;
    prefix?: string;
    suffix?: string;
}
/** A number field. */
export interface GenUiNumber {
    kind: 'number';
    id: string;
    label: string;
    value: number;
    min?: number;
    max?: number;
    prefix?: string;
    suffix?: string;
}
/** A checkbox; its value is 1 or 0 in a formula. */
export interface GenUiCheckbox {
    kind: 'checkbox';
    id: string;
    label: string;
    value?: boolean;
}
/** A choice among fixed options. */
export interface GenUiSelect {
    kind: 'select';
    id: string;
    label: string;
    options: string[];
    value: string;
}
/** Several values chosen from fixed options. */
export interface GenUiMultiselect {
    kind: 'multiselect';
    id: string;
    label: string;
    options: string[];
    values?: string[];
}
/** A day, written as `YYYY-MM-DD`. */
export interface GenUiDate {
    kind: 'date';
    id: string;
    label: string;
    value: string;
    min?: string;
    max?: string;
}
/** A span of days; `{id}` reads as `from – to`. */
export interface GenUiDateRange {
    kind: 'daterange';
    id: string;
    label: string;
    from: string;
    to: string;
    min?: string;
    max?: string;
}
/** One tab: a label and the tree it shows. */
export interface GenUiTab {
    label: string;
    children: GenUiNode[];
}
/** Parts of an answer read one at a time, chosen from a row of labels. */
export interface GenUiTabs {
    kind: 'tabs';
    tabs: GenUiTab[];
}
/** One folded section of an accordion. */
export interface GenUiAccordionItem {
    title: string;
    open?: boolean;
    children: GenUiNode[];
}
/** Parts of an answer folded under their own titles. */
export interface GenUiAccordion {
    kind: 'accordion';
    items: GenUiAccordionItem[];
}
/**
 * A control that answers the model: pressing it sends `send` as a new message,
 * built from the state the person set. The only way an interface speaks back.
 */
export interface GenUiButton {
    kind: 'button';
    label: string;
    send: string;
    tone?: 'primary' | 'neutral' | 'danger';
}
/** One step of an ordered procedure: the title is the act, the detail is one line. */
export interface GenUiStep {
    title: string;
    detail?: string;
    /** A time or a day the step belongs to, when the procedure has one. */
    when?: string;
}
/** A procedure in order — what to do, and in what order. */
export interface GenUiSteps {
    kind: 'steps';
    title?: string;
    entries: GenUiStep[];
}
/** One label-and-value pair. */
export interface GenUiFact {
    label: string;
    value: string;
    tone?: GenUiTone;
}
/** A short set of key figures, meant to be read at a glance. */
export interface GenUiFacts {
    kind: 'facts';
    title?: string;
    entries: GenUiFact[];
}
/** A snippet to copy, highlighted in its own language. */
export interface GenUiCode {
    kind: 'code';
    language?: string;
    text: string;
}
export type GenUiNode = GenUiBox | GenUiSection | GenUiTimeline | GenUiChoiceCards | GenUiTextInput | GenUiForm | GenUiTitle | GenUiText | GenUiDivider | GenUiCallout | GenUiBadge | GenUiChart | GenUiStat | GenUiProgress | GenUiTable | GenUiList | GenUiSteps | GenUiFacts | GenUiCode | GenUiSlider | GenUiNumber | GenUiCheckbox | GenUiSelect | GenUiMultiselect | GenUiDate | GenUiDateRange | GenUiTabs | GenUiAccordion | GenUiButton;
/** One widget: an optional heading and the tree under it. */
export interface GenUiRender {
    title?: string;
    tree: GenUiNode;
}
/**
 * How a turn draws an interface: the model writes the tree as a fenced block
 * inside the answer, and the loop lifts it out of the stream before any surface
 * sees it. There is no tool and no second request — the widget rides the answer
 * it belongs to.
 *
 * The price of the round trip saved is the correction saved with it: a tool call
 * that came back malformed could be sent back with the schema's complaint and the
 * model could fix it in place, where a block the schema refuses is refused for
 * good, and the words show instead. So the teaching has to carry what the tool's
 * JSON Schema used to: the catalog, spelled out, and the example.
 */
/** The word in the fence that opens a block. */
export declare const GENUI_FENCE_TAG = "genui";
/**
 * Whether the model's own words open a widget. One test, for the raw copy: a turn has
 * something the plain copy does not — worth a `Copy raw` beside it — exactly when this
 * is true of what it wrote, or when it reasoned, or when it called a tool.
 */
export declare function holdsGenUi(text: string): boolean;
/** The shape a widget arrives in, whatever carried it: a heading, and its tree. */
/**
 * A widget out of a tree that reached us as data — the JSON a block carried, or
 * the arguments of a session stored while a turn could draw by calling a tool —
 * checked rather than trusted: a transcript is read back from disk, so a tree that
 * is no longer the shape it was written as is dropped instead of drawn broken. The
 * same rule `todosFromArgs` and the panel's own reader follow.
 */
export declare function genUiFromArgs(args: unknown): GenUiRender | null;
/**
 * A widget out of the body of a block. The body is model text, so it fails the
 * way text fails: whatever is not a tree the schema accepts is refused, and the
 * caller is left holding the words rather than a broken widget.
 */
export declare function genUiFromBlock(body: string): GenUiRender | null;
/**
 * A widget out of a block still being written — the same tree, read while it streams.
 *
 * The text handed here is a strict prefix of what the model will write, and this only
 * ever cuts it short and closes what it left open: it never repairs a character, moves
 * a bracket or invents a value. So a draft is a prefix of the tree that is coming, drawn
 * because the schema accepted it — never a guess at what the model means. A prefix that
 * cannot be one (a `facts` entry whose value has not arrived, a number written up to its
 * decimal point) is refused like any other bad tree, and the next token tries again.
 */
export declare function genUiFromPartial(body: string): GenUiRender | null;
/**
 * The teaching, as its own section of the system prompt, and the only place it is
 * told. The field list stands in for the JSON Schema the tool used to carry: a
 * block arrives as text, so without it the catalog would be a guess.
 * `genui-fence.test.ts` holds it against the schema — every kind the schema
 * accepts is named here, and no other.
 */
export declare const GENUI_SECTION: string;
