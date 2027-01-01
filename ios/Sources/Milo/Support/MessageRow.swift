import SwiftUI
import UIKit

/// Anything landing in the thread coming in: it rises a little and clears as it lands. The
/// browser's own entrance for what appears there — a message, a call line, a to-do card, the
/// wait line — at the duration the browser gives them, so an arrival is drawn the same way on
/// both surfaces.
///
/// The entrance belongs to the transaction the thing arrives in and not to the row: what a turn
/// writes mid-stream is `StreamingText`'s to draw, line by line, and a thread replayed from a
/// stored session — where every row lands in one update and nothing is animated — is simply
/// there.
struct SettlesIn: Transition {
    /// How long it takes: the browser's own 380ms for something coming in.
    static let motion: Animation = .smooth(duration: 0.38)

    func body(content: Content, phase: TransitionPhase) -> some View {
        content
            .opacity(phase.isIdentity ? 1 : 0)
            .blur(radius: phase.isIdentity ? 0 : 6)
            .offset(y: phase.isIdentity ? 0 : 12)
    }
}

/// The person's own message launching out of the composer into the thread: a crisp upward
/// spring with a gentle scale and blur clear anchored at the trailing edge where the send
/// control sits.
struct UserMessageArrival: Transition {
    static let motion: Animation = .spring(duration: 0.38, bounce: 0.16)

    func body(content: Content, phase: TransitionPhase) -> some View {
        content
            .opacity(phase.isIdentity ? 1 : 0)
            .scaleEffect(phase.isIdentity ? 1 : 0.9, anchor: .bottomTrailing)
            .blur(radius: phase.isIdentity ? 0 : 4)
            .offset(y: phase.isIdentity ? 0 : 28)
    }
}

/// One thread giving way to another: the words a session is opened from cross-fade with the
/// ones the handshake brought, rising a little as they land. Slower and quieter than
/// `SettlesIn` — this is a whole conversation arriving at once, not a message into one.
struct ThreadSwap: Transition {
    func body(content: Content, phase: TransitionPhase) -> some View {
        content
            .opacity(phase.isIdentity ? 1 : 0)
            .offset(y: phase.isIdentity ? 0 : 8)
    }
}

struct MessageRow: View, Equatable {
    let message: AppModel.Message
    /// Which turn this message belongs to — what a fork cuts at.
    let turn: Int
    /// The words asking again would send, on the one answer it belongs to.
    let regenerate: (prompt: String, upToTurn: Int)?
    /// The words picked out of this answer, handed to the composer. Only the answer wears
    /// it: the person's own bubble is read, not answered.
    let onQuote: (String) -> Void
    /// The person's own message, back in the composer to be said again — with the turn the
    /// session is forked at, so the edit replaces the message rather than following it.
    let onEdit: (String, Int) -> Void
    var onRestore: (AppModel.Message) -> Void = { _ in }
    /// A message read back rather than spoken to — a routine's run. The controls that
    /// answer it (quote, ask again, fork) are left off, so a past run is read, not acted on.
    var readOnly = false
    /// Which of the answer's pieces this row draws, when a settled turn is too long to be
    /// one row — see `chunk`. Nil is the whole message, the way every other screen draws it.
    var groups: Range<Int>? = nil
    /// Whether this row carries the message's own head — what signs it, and its thinking —
    /// and the foot a finished answer offers. The rows a long turn is cut into carry neither:
    /// the first keeps the head, the last keeps the foot.
    var head = true
    var foot = true
    /// A whole-message quote is useful on an earlier answer; the latest one is already in context.
    var canQuoteMessage = true
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    nonisolated static func == (lhs: MessageRow, rhs: MessageRow) -> Bool {
        lhs.message == rhs.message
            && lhs.turn == rhs.turn
            && lhs.regenerate?.prompt == rhs.regenerate?.prompt
            && lhs.regenerate?.upToTurn == rhs.regenerate?.upToTurn
            && lhs.readOnly == rhs.readOnly
            && lhs.groups == rhs.groups
            && lhs.head == rhs.head
            && lhs.foot == rhs.foot
            && lhs.canQuoteMessage == rhs.canQuoteMessage
    }

    private var drawn: [Drawn] { Self.drawn(of: message) }

    /// How many pieces an answer draws: one per run of consecutive calls and one per other
    /// part. A settled turn longer than `chunk` is drawn as several rows of these pieces, so
    /// a thread opens and scrolls without laying out the whole of every long answer at once.
    static func pieceCount(of message: AppModel.Message) -> Int {
        var count = 0
        var inToolRun = false
        for part in message.parts {
            switch part {
            case .other:
                continue
            case .tool:
                if !inToolRun {
                    count += 1
                    inToolRun = true
                }
            case .text, .reasoning, .todo, .ui, .verification:
                count += 1
                inToolRun = false
            }
        }
        return count
    }

    /// How many pieces one row may hold. Two of them are a screenful of prose: the rest of a
    /// long turn is only built as it comes into reach, so entering the thread costs what is
    /// on the screen rather than the whole of every answer.
    static let chunk = 2

    private static func drawn(of message: AppModel.Message) -> [Drawn] {
        var out: [Drawn] = []
        for part in message.parts {
            switch part {
            case .other:
                continue
            case .tool(let call):
                if case .calls(var earlier)? = out.last {
                    out[out.count - 1] = .calls([])
                    earlier.append(call)
                    out[out.count - 1] = .calls(earlier)
                } else {
                    out.append(.calls([call]))
                }
            case .text, .reasoning, .todo, .ui, .verification:
                out.append(.one(part))
            }
        }
        return out
    }

    /// The pieces this row draws: the whole answer, or the stretch of it this row holds.
    private var groupsToDraw: [(offset: Int, element: Drawn)] {
        let all = Array(drawn.enumerated())
        guard let groups else { return all }
        return all.filter { groups.contains($0.offset) }
    }

    /// One part on its own, or the run of calls it belongs to.
    private enum Drawn {
        case one(WirePart)
        case calls([ToolMark])
    }

    /// Whether the block being written is a widget: it is drawn as it grows, so the wait
    /// line has nothing to add while it is. The browser's own rule, read the same way.
    private var drawingADraft: Bool {
        if case .ui(_, true)? = message.parts.last { return true }
        return false
    }

    var body: some View {
        if message.isUser {
            let imageDrafts = message.drafts.filter(\.image)
            let fileDrafts = message.drafts.filter { !$0.image }
            let imageAttachments = message.attachments.filter(\.image)
            let fileAttachments = message.attachments.filter { !$0.image }
            let hasBubbleContent = !message.prose.isEmpty
                || !fileDrafts.isEmpty
                || !fileAttachments.isEmpty
                || message.status != nil

            HStack {
                Spacer(minLength: 48)
                VStack(alignment: .trailing, spacing: MiloTheme.Space.two) {
                    // Images sit outside the user's bubble so they read cleanly without a
                    // coloured frame around them, matching the composer's own preview.
                    if !imageDrafts.isEmpty {
                        DraftAttachments(items: imageDrafts, alignment: .trailing, sending: message.status == "Sending…")
                    }
                    if !imageAttachments.isEmpty {
                        Attachments(items: imageAttachments, alignment: .trailing)
                    }
                    if hasBubbleContent {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                            if !message.prose.isEmpty {
                                Prose(text: message.prose, color: MiloTheme.userBubbleText)
                            }
                            if !fileDrafts.isEmpty {
                                DraftAttachments(items: fileDrafts)
                            }
                            if !fileAttachments.isEmpty {
                                Attachments(items: fileAttachments)
                            }
                            if let status = message.status {
                                Text(status).font(MiloTheme.Text.small).foregroundStyle(MiloTheme.userBubbleText)
                            }
                        }
                        .padding(.horizontal, MiloTheme.Space.four)
                        .padding(.vertical, MiloTheme.Space.three)
                        .background(MiloTheme.accent, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))
                        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))
                    }
                }
                .contextMenu { menu }
            }
        } else {
            VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                if head, let bot = message.bot {
                    let liveBot = model.crewBots.first(where: { $0.id == bot.id })
                    let displayName = liveBot?.name ?? bot.name
                    let displayHandle = liveBot?.handle ?? bot.handle
                    HStack(spacing: MiloTheme.Space.two) {
                        CrewBotAvatar(
                            avatar: CrewAvatarModel.resolved(wire: liveBot?.avatar ?? bot.avatar, id: bot.id, name: displayName),
                            state: message.streaming ? "running" : nil,
                            size: 32,
                            animated: message.streaming
                        )
                        Text(displayName)
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .lineLimit(1)
                        if let handle = displayHandle, !handle.isEmpty {
                            Text("@\(handle)")
                                .font(MiloTheme.Text.meta.monospaced())
                                .foregroundStyle(MiloTheme.muted)
                                .lineLimit(1)
                        }
                    }
                }
                // A routine's delivery signs itself: the routine it came from and when
                // it landed, over the answer. A message nobody in this chat asked for
                // does not read as the reply to what the person just said.
                if head, let routine = message.routine {
                    HStack(spacing: MiloTheme.Space.two) {
                        Image(systemName: "repeat")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(MiloTheme.muted)
                        Text(routine.name)
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if routine.failed == true {
                            Text("failed")
                                .font(MiloTheme.Text.meta.weight(.semibold))
                                .foregroundStyle(MiloTheme.danger)
                        }
                        Spacer(minLength: MiloTheme.Space.two)
                        Text(RelativeTime.when(routine.at))
                            .font(MiloTheme.Text.meta)
                            .foregroundStyle(MiloTheme.muted)
                    }
                }
                // A `/sessions` answer is its cards: the words the command replied with are
                // the same list in text, and drawing both would say it twice. The parts and
                // the toolbar step aside for them, as the browser's own do.
                if let cards = message.cards, !cards.isEmpty {
                    SessionCards(cards: cards)
                } else {
                    ForEach(groupsToDraw, id: \.offset) { _, group in
                        // What appears in an answer settles in as it lands — a call, a
                        // to-do list, a widget, the paragraph after a call — which is the
                        // browser's own entrance for those same pieces.
                        Group {
                            switch group {
                            case .calls(let calls):
                                ToolChain(calls: calls)
                            case .one(let part):
                                PartView(part: part, onQuote: onQuote, isStreaming: message.streaming)
                            }
                        }
                        .transition(SettlesIn())
                    }
                    if foot, !message.attachments.isEmpty {
                        Attachments(items: message.attachments)
                    }
                    // The wait for the model's next output or provider-signaled reasoning,
                    // wherever it falls. A widget being drawn is the work showing itself,
                    // which is why the browser leaves its own line off while one is.
                    if foot, !drawingADraft {
                        if message.waitPhase == .thinking {
                            WaitLine(label: "Thinking", icon: "brain", dots: false)
                                .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.96, anchor: .leading)))
                        } else if message.waitPhase == .waitingResponse {
                            WaitLine(label: "Waiting for response", dots: true)
                                .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.96, anchor: .leading)))
                        }
                    }
                    if foot, let error = message.error {
                        Text(error)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.danger)
                            .padding(.horizontal, MiloTheme.Space.three)
                            .padding(.vertical, MiloTheme.Space.two)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                    } else if foot, let status = message.status {
                        Text(status)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                    if foot, !message.streaming, isChatGptAuthError(message.error ?? message.prose) {
                        HStack(spacing: MiloTheme.Space.two) {
                            Button {
                                Task {
                                    model.openProvidersSettings()
                                    await model.signInChatGpt()
                                }
                            } label: {
                                Text("Sign in with ChatGPT")
                                    .font(MiloTheme.Text.small.weight(.semibold))
                                    .foregroundStyle(MiloTheme.accentOn)
                                    .padding(.horizontal, MiloTheme.Space.three)
                                    .padding(.vertical, MiloTheme.Space.two)
                                    .background(Capsule().fill(MiloTheme.accent))
                            }
                            .buttonStyle(PressableStyle())

                            Button {
                                model.openProvidersSettings()
                            } label: {
                                Text("Providers")
                                    .font(MiloTheme.Text.small.weight(.semibold))
                                    .foregroundStyle(MiloTheme.foreground)
                                    .padding(.horizontal, MiloTheme.Space.three)
                                    .padding(.vertical, MiloTheme.Space.two)
                                    .background(Capsule().fill(MiloTheme.surfaceWarm))
                            }
                            .buttonStyle(PressableStyle())
                        }
                    }
                    // The controls the browser draws under an answer. A turn still being
                    // written has nothing to act on yet, and a message with no words has
                    // nothing to copy. A routine's delivery is not a turn: there is
                    // nothing here to quote, fork or ask again.
                    if foot, !message.streaming, !message.prose.isEmpty, message.routine == nil {
                        MessageToolbar(message: message, turn: turn, regenerate: regenerate, onQuote: onQuote, readOnly: readOnly, canQuoteMessage: canQuoteMessage)
                            .transition(reduceMotion ? .opacity : .opacity.combined(with: .offset(y: 4)))
                    }
                }
                // The buttons a command drew, under its cards or its words: the pages of
                // `/sessions`, and anything else the daemon offers there.
                if foot, let actions = message.actions, !actions.isEmpty {
                    ActionRows(rows: actions, messageId: message.id.uuidString)
                }
            }
            // A routine's delivery is one filled block, the way the browser draws it —
            // the plan and the gate wear the same surface, never an outline.
            .padding(message.routine == nil ? 0 : MiloTheme.Space.four)
            .background(
                message.routine == nil ? Color.clear : MiloTheme.surface,
                in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg)
            )
            .frame(maxWidth: .infinity, alignment: .leading)
            // A piece of the answer appearing — a call, a to-do list, a widget — is what
            // animates here, told from the number of parts. Words growing inside a piece are
            // not: those fade in line by line where they are drawn.
            .animation(reduceMotion ? nil : SettlesIn.motion, value: message.parts.count)
            .animation(reduceMotion ? nil : .smooth(duration: 0.24), value: message.waitPhase)
            .animation(reduceMotion ? nil : .smooth(duration: 0.26), value: message.streaming)
        }
    }

    private func isChatGptAuthError(_ text: String) -> Bool {
        guard !text.isEmpty else { return false }
        return text.contains("ChatGPT is not signed in")
            || text.contains("ChatGPT sign-in failed")
            || text.contains("refresh_token_invalidated")
            || text.contains("Your session has ended")
    }

    /// What can be done with the person's own message, behind the press: its words, the
    /// words again as an edit, and — when the turn is more than prose — the turn copied
    /// whole or, without the tool output, the path it walked, where the arguments and
    /// results the drawn parts leave out still live. The answer's own controls stand under
    /// it instead, so nothing here is said twice.
    @ViewBuilder
    private var menu: some View {
        menuItem("Copy", "doc.on.doc") { UIPasteboard.general.string = message.prose }
        if let id = message.deliveryId, message.status != "Sending…", message.status != "Queued" {
            menuItem("Restore", "arrow.uturn.backward") { onRestore(message) }
            menuItem("Dismiss", "xmark") { model.dismissDelivery(id) }
        }
        // The words back in the composer and said again: the session forks before them, so
        // the edit replaces the message instead of following it. Not while a turn runs —
        // it would fork mid-answer.
        if message.deliveryId == nil {
            menuItem("Edit", "pencil", disabled: model.busy) { onEdit(message.prose, turn - 1) }
        }
        if let raw = message.raw {
            rawCopyMenu(raw: raw, rawNoOutput: message.rawNoOutput)
        }
        if let tokens = message.tokens {
            menuItem("\(tokens.input) in · \(tokens.output) out", "cpu", disabled: true) {}
        }
    }
}

/// One turn copied raw, the two ways, behind the one control both menus offer. With the
/// output is the turn whole; without it is the path it walked — the thinking, the words
/// and every call with its arguments, a failed result still said — offered only where it
/// reads any differently from the whole. Declared once here, so the person's menu and the
/// answer's dots cannot draw the pair differently.
func rawCopyMenu(raw: String, rawNoOutput: String?) -> some View {
    Menu {
        menuItem("With output", "doc.plaintext") { UIPasteboard.general.string = raw }
        if let rawNoOutput {
            menuItem("Without output", "text.badge.minus") { UIPasteboard.general.string = rawNoOutput }
        }
    } label: {
        Label {
            Text("Copy raw")
        } icon: {
            Image(systemName: "curlybraces")
        }
    }
    .tint(MiloTheme.foreground)
}

/// The controls under a finished answer, the ones the browser draws there: the words
/// copied, the answer quoted whole and the answer asked again, and — behind the dots — the
/// session forked from this turn, what it cost and the turn copied whole.
///
/// The glyph and nothing around it, which is the same control the page draws: with no
/// pointer to hover with, a phone leaves to the press what the browser saves for the
/// hover. The fork, the cost and the raw copy are not repeated beside it — the browser
/// keeps those behind the dots too.
struct MessageToolbar: View {
    let message: AppModel.Message
    /// Which turn this answer belongs to, and what asking again would send.
    let turn: Int
    let regenerate: (prompt: String, upToTurn: Int)?
    /// The words picked out of this answer, handed to the composer.
    let onQuote: (String) -> Void
    /// A message read back rather than answered: only Copy is offered.
    var readOnly = false
    var canQuoteMessage = true
    @Environment(AppModel.self) private var model
    @State private var copied = false
    @State private var showSources = false

    var body: some View {
        // The browser's own rhythm: the controls sit as close as their own boxes allow,
        // and the box around a mark is what keeps them apart. Nothing between them but
        // the height of the row.
        HStack(spacing: 0) {
            control(copied ? "checkmark" : "doc.on.doc", label: copied ? "Copied" : "Copy", leading: true) {
                UIPasteboard.general.string = message.prose
                copied = true
                Task {
                    try? await Task.sleep(for: .seconds(2))
                    copied = false
                }
            }
            // The answer whole, to answer. The browser keeps this a press deeper, in the
            // message's own menu; a phone has the room, and one press is what it has.
            if !readOnly, canQuoteMessage {
                control("text.quote", label: "Quote") { onQuote(message.prose) }
            }
            if let regenerate {
                control("arrow.clockwise", label: "Ask this again", disabled: model.busy) {
                    Task { await model.regenerate(prompt: regenerate.prompt, upToTurn: regenerate.upToTurn) }
                }
            }
            // Only where it holds something: an answer read back from the transcript
            // carries neither its cost nor its raw copy, and dots over an empty menu
            // are a control that promises what it cannot do.
            if !readOnly, message.tokens != nil || message.raw != nil {
                more
            }
            if let sources = message.sources, !sources.isEmpty {
                SourcesPillButton(sources: sources) {
                    showSources = true
                }
                .padding(.leading, 6)
            }
        }
        // Trim the top box padding so the visual gap under the text stays tight while
        // keeping the 28pt touch target height.
        .padding(.top, -6)
        .sheet(isPresented: $showSources) {
            if let sources = message.sources, !sources.isEmpty {
                SourcesSheet(sources: sources)
            }
        }
    }

    /// What the dots hold: the session forked from this turn, what the answer cost, and
    /// the turn as it was said — the model's words, its thinking and every call with its
    /// arguments and result, or the same path with the results' own text left out.
    private var more: some View {
        Menu {
            if let tokens = message.tokens {
                menuItem("\(tokens.input) in · \(tokens.output) out", "cpu", disabled: true) {}
            }
            // SF's branch arrows each carry a triangle, and at this size the triangle is
            // the whole mark; the branch alone reads as the one thing it says.
            menuItem("Fork session from here", "arrow.triangle.branch", disabled: model.busy) {
                Task { await model.fork(from: turn) }
            }
            if let raw = message.raw {
                rawCopyMenu(raw: raw, rawNoOutput: message.rawNoOutput)
            }
        } label: {
            glyph("ellipsis")
        }
        .accessibilityLabel("More")
    }

    private func control(
        _ name: String,
        label: String,
        disabled: Bool = false,
        leading: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) { glyph(name, leading: leading) }
            .buttonStyle(PressableStyle())
            .disabled(disabled)
            .opacity(disabled ? 0.35 : 1)
            .accessibilityLabel(label)
    }

    /// The mark itself, in the box a finger needs — the shape every one of these
    /// controls shares, so the row lines up whatever the glyph is.
    private func glyph(_ name: String, leading: Bool = false) -> some View {
        Image(systemName: name)
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(MiloTheme.muted)
            .frame(width: leading ? 28 : 32, height: 28, alignment: leading ? .leading : .center)
            .contentShape(Rectangle())
    }
}

private struct SourcesPillButton: View {
    let sources: [TurnSource]
    let action: () -> Void

    private var previewDomains: [String] {
        var seen: [String] = []
        for source in sources where !seen.contains(source.domain) {
            seen.append(source.domain)
            if seen.count == 3 { break }
        }
        return seen
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                HStack(spacing: -5) {
                    ForEach(previewDomains, id: \.self) { domain in
                        SourceFavicon(domain: domain, size: 20)
                            .overlay(Circle().stroke(MiloTheme.background, lineWidth: 1.5))
                    }
                }
                Text("Sources")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(MiloTheme.muted)
            }
            .padding(.trailing, 4)
            .frame(height: 28)
            .contentShape(Capsule())
        }
        .buttonStyle(PressableStyle())
        .accessibilityLabel("Sources (\(sources.count))")
    }
}

private struct SourceFavicon: View {
    let domain: String
    let size: CGFloat

    private var iconURL: URL? {
        var components = URLComponents(string: "https://www.google.com/s2/favicons")
        components?.queryItems = [
            URLQueryItem(name: "domain", value: domain),
            URLQueryItem(name: "sz", value: "32")
        ]
        return components?.url
    }

    private var fallback: some View {
        Text(String(domain.prefix(1)).uppercased())
            .font(.system(size: size * 0.5, weight: .semibold))
            .foregroundStyle(MiloTheme.muted)
    }

    var body: some View {
        ZStack {
            Circle().fill(MiloTheme.surfaceRaised)
            if let iconURL {
                AsyncImage(url: iconURL) { phase in
                    if case .success(let image) = phase {
                        image
                            .resizable()
                            .scaledToFit()
                            .frame(width: size * 0.72, height: size * 0.72)
                            .clipShape(Circle())
                    } else {
                        fallback
                    }
                }
            } else {
                fallback
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

private struct SourcesSheet: View {
    let sources: [TurnSource]
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                HStack(alignment: .center) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Sources")
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        Text(sources.count == 1 ? "1 source" : "\(sources.count) sources")
                            .font(MiloTheme.Text.meta)
                            .foregroundStyle(MiloTheme.muted)
                    }
                    Spacer()
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .frame(width: 32, height: 32)
                            .background(MiloTheme.surface, in: Circle())
                            .overlay(Circle().stroke(MiloTheme.borderSoft, lineWidth: 1))
                    }
                    .buttonStyle(PressableStyle())
                    .accessibilityLabel("Close")
                }

                VStack(spacing: MiloTheme.Space.two) {
                    ForEach(sources) { source in
                        Button {
                            if let url = URL(string: source.url) {
                                openURL(url)
                            }
                        } label: {
                            HStack(alignment: .center, spacing: MiloTheme.Space.three) {
                                SourceFavicon(domain: source.domain, size: 22)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(source.displayTitle ?? source.domain)
                                        .font(MiloTheme.Text.body.weight(.medium))
                                        .foregroundStyle(MiloTheme.foreground)
                                        .multilineTextAlignment(.leading)
                                        .lineLimit(2)
                                    if source.displayTitle != nil {
                                        Text(source.domain)
                                            .font(MiloTheme.Text.meta)
                                            .foregroundStyle(MiloTheme.muted)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer(minLength: MiloTheme.Space.two)
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(MiloTheme.muted)
                            }
                            .padding(.horizontal, MiloTheme.Space.four)
                            .padding(.vertical, MiloTheme.Space.three)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: MiloTheme.Radius.md, style: .continuous)
                                    .fill(MiloTheme.surface)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: MiloTheme.Radius.md, style: .continuous)
                                    .stroke(MiloTheme.borderSoft, lineWidth: 1)
                            )
                        }
                        .buttonStyle(PressableStyle())
                    }
                }
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.six)
            .padding(.bottom, MiloTheme.Space.six)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
        }
        .miloWallpaperBackground()
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(MiloTheme.background)
    }
}

/// The sessions a `/sessions` command drew, in place of its words: one filled row each, the
/// way this platform lists a choice. A press opens the session it names — choosing one is
/// what the command was for. The command's own text listing is the same list, so it is not
/// drawn beside these.
struct SessionCards: View {
    let cards: [SessionCardItem]
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: MiloTheme.Space.two) {
            ForEach(cards) { card in
                Button { model.act("resume:\(card.id)", messageId: nil) } label: {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        HStack(spacing: MiloTheme.Space.two) {
                            Text(card.title ?? card.id)
                                .font(MiloTheme.Text.base.weight(.semibold))
                                .foregroundStyle(MiloTheme.foreground)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: MiloTheme.Space.two)
                            Text(card.id)
                                .font(MiloTheme.Text.meta.monospaced())
                                .foregroundStyle(MiloTheme.muted)
                                .lineLimit(1)
                        }
                        HStack(spacing: MiloTheme.Space.three) {
                            Text("\(card.messageCount) msgs")
                            Text(card.when)
                            Spacer(minLength: 0)
                        }
                        .font(MiloTheme.Text.meta)
                        .foregroundStyle(MiloTheme.muted)
                        if !card.summary.isEmpty {
                            Text(card.summary)
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.foreground2)
                                .lineLimit(2)
                        }
                    }
                    .padding(MiloTheme.Space.three)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(PressableStyle())
                .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
            }
        }
    }
}

/// The buttons a command drew, under its reply: one filled row each, the browser's own shape.
/// A button that is not actionable is drawn inert — a marker such as the page count, never a
/// control that promises what it cannot do — and the rest travel as an `action` naming this
/// message, so the daemon answers back into the same bubble.
struct ActionRows: View {
    let rows: [ActionRow]
    let messageId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                HStack(spacing: MiloTheme.Space.one) {
                    ForEach(row) { button in
                        item(button)
                    }
                }
                .padding(.horizontal, MiloTheme.Space.one)
                .padding(.vertical, MiloTheme.Space.one)
                .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
            }
        }
    }

    @ViewBuilder
    private func item(_ button: ActionButton) -> some View {
        if button.disabled == true {
            Text(button.label)
                .font(MiloTheme.Text.small.monospaced())
                .foregroundStyle(MiloTheme.muted)
                .padding(.horizontal, MiloTheme.Space.three)
                .padding(.vertical, MiloTheme.Space.two)
        } else if let url = button.url.flatMap(URL.init(string:)) {
            Link(destination: url) { label(button) }
        } else {
            Button { model.act(button.id, messageId: messageId) } label: { label(button) }
                .buttonStyle(PressableStyle())
        }
    }

    private func label(_ button: ActionButton) -> some View {
        Text(button.label)
            .font(MiloTheme.Text.base)
            .foregroundStyle(tone(button))
            .padding(.horizontal, MiloTheme.Space.three)
            .padding(.vertical, MiloTheme.Space.two)
            .background {
                RoundedRectangle(cornerRadius: MiloTheme.Radius.sm)
                    .fill(button.style == "primary" ? MiloTheme.accent : Color.clear)
            }
    }

    /// The tone a button's words wear: the accent only on the one the person is meant to
    /// press, the semantic colours where the daemon names one, and the quiet foreground
    /// otherwise.
    private func tone(_ button: ActionButton) -> Color {
        switch button.style {
        case "primary": return MiloTheme.accentOn
        case "danger": return MiloTheme.danger
        case "success": return MiloTheme.success
        default: return MiloTheme.foreground2
        }
    }
}

/// The files delivered into this conversation. A picture shows itself; anything else is
/// a row to open. The bytes are fetched from the daemon behind the attachment's id, with
/// the token in the query because an image loader sends no header — the same request the
/// browser makes.
struct Attachments: View {
    let items: [FrameAttachment]
    var alignment: HorizontalAlignment = .leading
    @Environment(AppModel.self) private var model
    @Namespace private var zoom
    @State private var presentation: ViewerPresentation?

    private struct ViewerPresentation: Identifiable {
        let id = UUID()
        let items: [PictureItem]
        let initialIndex: Int
        var sourceId: String
    }

    private var images: [FrameAttachment] { items.filter(\.image) }
    private var others: [FrameAttachment] { items.filter { !$0.image } }
    private static let gridColumns = [
        GridItem(.flexible(), spacing: MiloTheme.Space.two, alignment: .top),
        GridItem(.flexible(), spacing: MiloTheme.Space.two, alignment: .top),
    ]

    private func openGallery(at tapped: FrameAttachment) {
        let gallery = images.compactMap { entry -> PictureItem? in
            guard let url = model.attachmentURL(entry.id) else { return nil }
            return PictureItem(id: entry.id, url: url, alt: entry.name)
        }
        guard let idx = gallery.firstIndex(where: { $0.id == tapped.id }) else { return }
        presentation = ViewerPresentation(items: gallery, initialIndex: idx, sourceId: tapped.id)
    }

    var body: some View {
        VStack(alignment: alignment, spacing: MiloTheme.Space.two) {
            if images.count == 1, let item = images.first, let url = model.attachmentURL(item.id) {
                Picture(url: url, alt: item.name, alignment: alignment == .trailing ? .trailing : .leading)
            } else if images.count == 2 {
                HStack(alignment: .top, spacing: MiloTheme.Space.two) {
                    ForEach(images) { item in
                        if let url = model.attachmentURL(item.id) {
                            thumbnail(item: item, url: url, maxWidth: nil)
                        }
                    }
                }
            } else if images.count > 2 {
                LazyVGrid(columns: Self.gridColumns, alignment: alignment, spacing: MiloTheme.Space.two) {
                    ForEach(images) { item in
                        if let url = model.attachmentURL(item.id) {
                            thumbnail(item: item, url: url, maxWidth: .infinity)
                        }
                    }
                }
            }

            ForEach(others) { item in
                if let url = model.attachmentURL(item.id) {
                    if item.isVideo {
                        VideoAttachment(url: url, name: item.name, size: item.size)
                    } else if item.isAudio {
                        AudioAttachment(url: url, name: item.name, size: item.size)
                    } else {
                        Link(destination: url) {
                            HStack(spacing: MiloTheme.Space.two) {
                                Image(systemName: "doc")
                                Text(item.name).lineLimit(1)
                                Spacer(minLength: MiloTheme.Space.two)
                                Text(Self.bytes(item.size))
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.muted)
                            }
                            .font(MiloTheme.Text.base)
                            .foregroundStyle(MiloTheme.foreground)
                            .padding(MiloTheme.Space.three)
                            .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                        }
                    }
                }
            }
        }
        .fullScreenCover(item: $presentation) { active in
            PictureViewer(
                items: active.items,
                initialIndex: active.initialIndex,
                onIndexChange: { next in
                    guard next < active.items.count else { return }
                    presentation?.sourceId = active.items[next].id
                }
            )
            .navigationTransition(.zoom(sourceID: active.sourceId, in: zoom))
            .presentationBackground(.clear)
        }
    }

    private func thumbnail(item: FrameAttachment, url: URL, maxWidth: CGFloat?) -> some View {
        AsyncImage(url: url) { phase in
            switch phase {
            case .success(let image):
                RevealingAttachmentImage(image: image) {
                    openGallery(at: item)
                }
                .matchedTransitionSource(id: item.id, in: zoom)
                .accessibilityLabel(item.name.isEmpty ? "Picture" : item.name)
                .accessibilityHint("Opens the picture to zoom")
            case .empty:
                RoundedRectangle(cornerRadius: MiloTheme.Radius.md)
                    .fill(MiloTheme.surface)
                    .frame(height: 160)
                    .overlay { ProgressView().controlSize(.small) }
                    .transition(.opacity)
            case .failure:
                Text("That picture could not be shown.")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
                    .transition(.opacity)
            @unknown default:
                EmptyView()
            }
        }
        .frame(maxWidth: maxWidth, maxHeight: Picture.chatMaxHeight, alignment: alignment == .trailing ? .trailing : .leading)
    }

    /// A file's size, read the same way for the file the daemon delivered into the chat and
    /// the one still in hand: the same fact on screen gets one reading of it.
    static func bytes(_ count: Int) -> String {
        if count < 1024 { return "\(count) B" }
        if count < 1024 * 1024 { return "\(Int((Double(count) / 1024).rounded())) KB" }
        return String(format: "%.1f MB", Double(count) / (1024 * 1024))
    }
}

private struct RevealingAttachmentImage: View {
    let image: Image
    let action: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var revealed = false

    var body: some View {
        Button(action: action) {
            image
                .resizable()
                .scaledToFit()
                .clipShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                .opacity(revealed || reduceMotion ? 1 : 0)
                .scaleEffect(revealed || reduceMotion ? 1 : 0.96)
                .onAppear {
                    guard !revealed else { return }
                    if reduceMotion {
                        revealed = true
                    } else {
                        withAnimation(.smooth(duration: 0.28)) {
                            revealed = true
                        }
                    }
                }
        }
        .buttonStyle(PressableStyle())
    }
}

/// One drawn part below an answer. A call is not one of them: every call belongs to the
/// chain it arrived in, and the chain is what knows how much of it to draw.
struct PartView: View {
    let part: WirePart
    /// The words picked out of this part of an answer, handed to the composer.
    let onQuote: (String) -> Void
    var isStreaming = false
    @Environment(AppModel.self) private var model

    var body: some View {
        switch part {
        case .text(let text):
            Prose(text: text, isStreaming: isStreaming, onQuote: isStreaming ? nil : onQuote)
        case .todo(let items):
            TodoRow(items: items)
        case .verification(let text, let ok):
            VerificationRow(text: text, ok: ok)
        case .ui(let widget, _):
            // A widget's button speaks the same way the composer does, so the message
            // it builds lands in the conversation as an ordinary turn.
            GenUiView(widget: widget) { words in
                withAnimation(SettlesIn.motion) { model.send(words) }
            }
        case .reasoning(let text, let label):
            Reasoning(text: text, label: label ?? "Thought")
        case .tool, .other:
            EmptyView()
        }
    }
}

/**
 What the model thought, under the answer it belongs to: the line saying how long it took,
 and the reasoning itself. Folded it is one quiet line, open it is the thought, and the
 press is what decides.

 Unlike a chain of calls, the display in Settings is the rule here rather than a starting
 point: a change to it reaches every thought on screen, including one opened by hand.
 */
struct Reasoning: View {
    let text: String
    let label: String
    @Environment(AppModel.self) private var model
    /// Nothing until the person touches it; the display answers until then.
    @State private var toggled: Bool?

    private var open: Bool { toggled ?? (model.thinking == "expanded") }

    var body: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            Button {
                withAnimation(.easeInOut(duration: 0.22)) { toggled = !open }
            } label: {
                Text(label)
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
                    // The whole line answers the press, not only the words on it.
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(PressableStyle())
            .accessibilityLabel(open ? "Hide thinking" : "Show thinking")

            if open {
                Text(text)
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
                    .textSelection(.enabled)
            }
        }
        // The display is the rule, not a starting point: when it changes, this thought —
        // and every other — follows it, including one the person opened by hand.
        .onChange(of: model.thinking) { _, _ in toggled = nil }
    }

}

/**
 A run of calls in one answer. One call is a line; two or more are a chain — the work a
 turn did, which in a long one fills the screen and answers a question nobody asked.
 Folded it is one quiet line, open it is the list, and the press is what decides.

 The chain is the phone's own: the browser draws every link of it. Its starting state is
 the setting in Settings, and a chain the person has touched keeps what they chose.
 */
struct ToolChain: View {
    let calls: [ToolMark]
    @AppStorage("tools-folded") private var foldedByDefault = false
    /// Nothing until the person touches it. That is what keeps the setting a starting
    /// point rather than a rule: a chain read open stays open when the setting changes
    /// under it — and, folded, it says out loud what is still running in it.
    @State private var chosen: Bool?

    private var folded: Bool { chosen ?? (foldedByDefault && calls.count > 1) }

    var body: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            if let only = calls.first, calls.count == 1 {
                ToolRow(tool: only)
            } else {
                Button {
                    withAnimation(.easeInOut(duration: 0.22)) { chosen = !folded }
                } label: {
                    HStack(spacing: MiloTheme.Space.two) {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(MiloTheme.muted)
                            .rotationEffect(.degrees(folded ? 0 : 90))
                        summary
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(PressableStyle())
                .accessibilityLabel(folded ? "Show \(calls.count) tool calls" : "Hide tool calls")

                if !folded {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        ForEach(Array(groupedCalls.enumerated()), id: \.offset) { _, segment in
                            switch segment {
                            case .single(let call):
                                ToolRow(tool: call)
                            case .computerGroup(let groupCalls):
                                ComputerToolGroup(calls: groupCalls)
                            }
                        }
                    }
                    .padding(.leading, MiloTheme.Space.four)
                }
            }
        }
    }

    private enum ToolChainSegment {
        case single(ToolMark)
        case computerGroup([ToolMark])
    }

    private var groupedCalls: [ToolChainSegment] {
        var out: [ToolChainSegment] = []
        var run: [ToolMark] = []
        func flush() {
            if run.count == 1, let only = run.first {
                out.append(.single(only))
            } else if run.count > 1 {
                out.append(.computerGroup(run))
            }
            run.removeAll(keepingCapacity: true)
        }
        for call in calls {
            if call.name.hasPrefix("computer_") {
                run.append(call)
            } else {
                flush()
                out.append(.single(call))
            }
        }
        flush()
        return out
    }

    /// What a folded chain says about itself: how many calls it holds, and — because a
    /// folded thing may not hide a failure or a wait — the light travelling along the
    /// words while one of them runs, and how many of them failed.
    private var summary: some View {
        let running = calls.contains { $0.state == "running" }
        let failed = calls.filter { $0.state == "failed" }.count
        return HStack(spacing: MiloTheme.Space.two) {
            if running {
                Glare(text: "\(calls.count) tool calls")
            } else {
                Text("\(calls.count) tool calls")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
            }
            if failed > 0 {
                // How many of them failed, not that they did: a chain of four with one
                // failure said "4 tool calls failed", which reads as all four.
                Text(failed == calls.count ? "all failed" : "\(failed) failed")
                    .font(MiloTheme.Text.meta)
                    .foregroundStyle(MiloTheme.danger)
            }
        }
        // The sweep handing over to the settled count, drawn rather than swapped.
        .animation(.easeInOut(duration: 0.22), value: running)
    }
}

/// Collapses consecutive `computer_*` calls into one live summary line showing
/// the latest desktop action, expanding all steps on tap.
struct ComputerToolGroup: View {
    let calls: [ToolMark]
    @AppStorage("tools-folded") private var foldedByDefault = false
    @State private var chosen: Bool?

    private var expanded: Bool { chosen ?? !foldedByDefault }
    private var running: Bool { calls.contains { $0.state == "running" } }
    private var failedCount: Int { calls.filter { $0.state == "failed" }.count }
    private var latest: ToolMark { calls.last! }
    private var latestText: String {
        latest.text.isEmpty ? ToolIcons.label(latest.name) : latest.text
    }
    private var markColor: Color {
        if running { return MiloTheme.accent }
        if failedCount > 0 { return MiloTheme.danger }
        return MiloTheme.muted
    }

    var body: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            Button {
                withAnimation(.easeInOut(duration: 0.22)) { chosen = !expanded }
            } label: {
                HStack(alignment: .center, spacing: MiloTheme.Space.two) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(MiloTheme.muted)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                    Image(systemName: ToolIcons.symbol(running ? latest.name : "computer_act"))
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(markColor)
                    if running {
                        Glare(text: "\(latestText) · \(calls.count) actions", font: MiloTheme.Text.body)
                            .lineLimit(1)
                    } else {
                        Text("\(calls.count) desktop actions")
                            .font(MiloTheme.Text.body)
                            .foregroundStyle(failedCount > 0 ? MiloTheme.danger : MiloTheme.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    if failedCount > 0 {
                        Text(failedCount == calls.count ? "all failed" : "\(failedCount) failed")
                            .font(MiloTheme.Text.meta)
                            .foregroundStyle(MiloTheme.danger)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(PressableStyle())
            .accessibilityLabel(expanded ? "Hide \(calls.count) desktop actions" : "Show \(calls.count) desktop actions")

            if expanded {
                VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                    ForEach(Array(calls.enumerated()), id: \.offset) { _, call in
                        ToolRow(tool: call)
                    }
                }
                .padding(.leading, MiloTheme.Space.four)
            }
        }
        .animation(.easeInOut(duration: 0.22), value: running)
    }
}

/// One tool call: the tool's mark says what it was and carries the state, the name carries
/// the colour and the one value worth showing stays quiet beside it. The call itself is the
/// control where there is something under it — a press opens what it came back with, whole,
/// and no line of its own stands between the call and the answer.
struct ToolRow: View {
    let tool: ToolMark
    @Environment(AppModel.self) private var model
    @State private var showingResult = false
    @State private var showingDrawer = false

    var body: some View {
        let bot = taskBotInfo
        let routine = bot == nil ? routineCreateInfo : nil
        let opensDrawer = bot != nil || routine != nil
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            if canOpen {
                Button {
                    if opensDrawer {
                        showingDrawer = true
                    } else {
                        withAnimation(.easeInOut(duration: 0.22)) { showingResult.toggle() }
                    }
                } label: {
                    header
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PressableStyle())
                .accessibilityLabel(opensDrawer ? detailLabel : (showingResult ? detailHiddenLabel : detailLabel))

                if !opensDrawer && showingResult {
                    let hasTextDetail = !(tool.input?.isEmpty ?? true) || !(tool.result?.isEmpty ?? true)
                    if let change = tool.change, !change.isEmpty {
                        changeBody(change)
                            .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                            .onTapGesture {
                                withAnimation(.easeInOut(duration: 0.22)) { showingResult = false }
                            }
                    } else if hasTextDetail || (tool.preview == nil && (tool.images?.isEmpty ?? true)) {
                        toolDetailBody(input: tool.input, output: tool.result)
                            .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                            .onTapGesture {
                                withAnimation(.easeInOut(duration: 0.22)) { showingResult = false }
                            }
                    }
                    if let preview = tool.preview {
                        ToolPreviewView(preview: preview, callId: tool.callId)
                    }
                    if let images = tool.images, !images.isEmpty {
                        ToolImagesView(items: images)
                    }
                }
            } else {
                header
            }
        }
        // A call changing state — running to kept, or to failed — is drawn as a change and not
        // a swap: the mark's colour, and the sweep handing over to the settled line.
        .animation(.easeInOut(duration: 0.22), value: tool.state)
        .sheet(isPresented: $showingDrawer) {
            if let bot = taskBotInfo {
                TaskBotDetailSheet(
                    tool: tool,
                    botAvatar: bot.avatar,
                    botName: bot.name,
                    subtitle: taskSubtitle(botName: bot.name)
                )
            } else if let routine = routineCreateInfo {
                RoutineCreateDetailSheet(tool: tool, routine: routine)
            }
        }
    }

    @ViewBuilder
    private var header: some View {
        if let bot = taskBotInfo {
            taskBotCard(avatar: bot.avatar, name: bot.name)
        } else if let routine = routineCreateInfo {
            routineCreateCard(routine)
        } else {
            line
        }
    }

    private func routineCreateCard(_ routine: RoutineCreateInfo) -> some View {
        let tone = failed ? MiloTheme.danger : MiloTheme.accent
        return HStack(alignment: routine.summary.isEmpty ? .center : .top, spacing: MiloTheme.Space.three) {
            Circle()
                .fill(tone.opacity(0.16))
                .frame(width: 28, height: 28)
                .overlay {
                    Image(systemName: ToolIcons.symbol("routine"))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(tone)
                }
                .padding(.top, routine.summary.isEmpty ? 0 : 1)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: MiloTheme.Space.two) {
                    if running && routine.summary.isEmpty {
                        Glare(text: routine.name, font: MiloTheme.Text.base.weight(.semibold), tone: MiloTheme.foreground)
                            .lineLimit(1)
                    } else {
                        Text(routine.name)
                            .font(MiloTheme.Text.base.weight(.semibold))
                            .foregroundStyle(failed ? MiloTheme.danger : MiloTheme.foreground)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer(minLength: MiloTheme.Space.two)

                    if failed {
                        Text("failed")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.danger)
                    }
                    if canOpen {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(MiloTheme.mutedStrong)
                    }
                }

                if !routine.summary.isEmpty {
                    if running {
                        Glare(text: routine.summary, font: MiloTheme.Text.small, tone: MiloTheme.mutedStrong)
                            .lineLimit(2)
                            .truncationMode(.tail)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text(routine.summary)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.mutedStrong)
                            .lineLimit(2)
                            .truncationMode(.tail)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, MiloTheme.Space.four)
        .padding(.vertical, MiloTheme.Space.three)
        .frame(maxWidth: .infinity, alignment: .leading)
        .miloGlassCard(radius: MiloTheme.Radius.lg, interactive: canOpen)
        .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
    }

    private func taskBotCard(avatar: CrewAvatarModel, name botName: String) -> some View {
        let subtitle = taskSubtitle(botName: botName)
        return HStack(alignment: subtitle.isEmpty ? .center : .top, spacing: MiloTheme.Space.three) {
            CrewBotAvatar(avatar: avatar, state: tool.state, size: 28, animated: running)
                .padding(.top, subtitle.isEmpty ? 0 : 1)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: MiloTheme.Space.two) {
                    if running && subtitle.isEmpty {
                        Glare(text: botName, font: MiloTheme.Text.base.weight(.semibold), tone: MiloTheme.foreground)
                            .lineLimit(1)
                    } else {
                        Text(botName)
                            .font(MiloTheme.Text.base.weight(.semibold))
                            .foregroundStyle(failed ? MiloTheme.danger : MiloTheme.foreground)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer(minLength: MiloTheme.Space.two)

                    if failed {
                        Text("failed")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.danger)
                    }
                    if canOpen {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(MiloTheme.mutedStrong)
                    }
                }

                if !subtitle.isEmpty {
                    if running {
                        Glare(text: subtitle, font: MiloTheme.Text.small, tone: MiloTheme.mutedStrong)
                            .lineLimit(2)
                            .truncationMode(.tail)
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        Text(subtitle)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.mutedStrong)
                            .lineLimit(2)
                            .truncationMode(.tail)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, MiloTheme.Space.four)
        .padding(.vertical, MiloTheme.Space.three)
        .frame(maxWidth: .infinity, alignment: .leading)
        .miloGlassCard(radius: MiloTheme.Radius.lg, interactive: canOpen)
        .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
    }

    private var line: some View {
        HStack(alignment: .center, spacing: MiloTheme.Space.two) {
            // The mark is the state: quiet at rest, accent for the call running now, red
            // on a failure — and the word beside it says the failure for whoever cannot
            // see the colour.
            if let bot = taskBotInfo {
                CrewBotAvatar(avatar: bot.avatar, state: tool.state, size: 24, animated: running)
            } else if tool.name == "crew" {
                CrewDrawerMark()
                    .foregroundStyle(state)
            } else {
                Image(systemName: ToolIcons.symbol(tool.name))
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(state)
            }
            // A call in flight is one swept line — the name and its value as the server
            // drew them, lit together, which is the browser's own treatment. Settled, the
            // whole line is drawn in the quiet tone, the mark being what carries the
            // state: it sits in the answer's own text, and the grey is what sets it
            // apart from it.
            if running {
                Glare(text: wholeLine, font: MiloTheme.Text.body)
                    .lineLimit(1)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: MiloTheme.Space.two) {
                    HStack(spacing: 0) {
                        Text(value.isEmpty ? name : "\(name) ")
                            .font(MiloTheme.Text.body)
                            .foregroundStyle(failed ? MiloTheme.danger : MiloTheme.muted)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if !value.isEmpty {
                            Text(value)
                                .font(MiloTheme.Text.body)
                                .foregroundStyle(failed ? MiloTheme.danger : MiloTheme.muted)
                                .lineLimit(1)
                                .truncationMode(value.contains("/") ? .middle : .tail)
                        }
                    }
                    // How much the call moved, in the same two tones the Work screen counts a
                    // folder's changes with: read on the line, before the fold is opened.
                    if totals.additions > 0 || totals.deletions > 0 {
                        HStack(spacing: MiloTheme.Space.one) {
                            if totals.additions > 0 {
                                Text("+\(totals.additions)").foregroundStyle(MiloTheme.success)
                            }
                            if totals.deletions > 0 {
                                Text("−\(totals.deletions)").foregroundStyle(MiloTheme.danger)
                            }
                        }
                        .font(MiloTheme.Text.meta.monospacedDigit())
                    }
                    if failed {
                        Text("failed").font(MiloTheme.Text.meta).foregroundStyle(MiloTheme.danger)
                    }
                }
            }
        }
    }

    /// The lines the call changed, once it is pressed: marked the way the Work screen marks
    /// a folder's changes — added green, removed red, both numbers in the gutter — so what
    /// the call did is read here rather than inferred from the sentence it returned.
    private func changeBody(_ files: [FileChange]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                ForEach(Array(files.enumerated()), id: \.offset) { _, file in
                    VStack(alignment: .leading, spacing: 0) {
                        if files.count > 1 {
                            Text(file.path + (file.created == true ? " (new)" : file.deleted == true ? " (deleted)" : ""))
                                .font(MiloTheme.Text.meta)
                                .foregroundStyle(MiloTheme.mutedStrong)
                                .padding(.bottom, MiloTheme.Space.one)
                        }
                        ForEach(Array(diffRuns(file.lines).enumerated()), id: \.offset) { _, run in
                            // One wash behind consecutive lines of the same kind so added or
                            // removed blocks read as a single uniform highlight without gaps.
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(run.lines.enumerated()), id: \.offset) { _, line in
                                    HStack(spacing: MiloTheme.Space.two) {
                                        Text(line.old.map(String.init) ?? "")
                                            .frame(width: 26, alignment: .trailing)
                                            .foregroundStyle(MiloTheme.mutedStrong)
                                        Text(line.new.map(String.init) ?? "")
                                            .frame(width: 26, alignment: .trailing)
                                            .foregroundStyle(MiloTheme.mutedStrong)
                                        Text(line.kind == "add" ? "+" : line.kind == "remove" ? "−" : " ")
                                            .foregroundStyle(line.kind == "add"
                                                ? MiloTheme.success
                                                : line.kind == "remove" ? MiloTheme.danger : MiloTheme.mutedStrong)
                                        Text(line.text.isEmpty ? " " : line.text)
                                            .foregroundStyle(MiloTheme.foreground2)
                                    }
                                    .font(MiloTheme.Text.mono)
                                    .padding(.vertical, 2)
                                    .padding(.horizontal, MiloTheme.Space.one)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                            .background(run.kind == "add"
                                ? MiloTheme.success.opacity(0.18)
                                : run.kind == "remove" ? MiloTheme.danger.opacity(0.15) : Color.clear)
                        }
                        if file.truncated == true {
                            Text("…")
                                .font(MiloTheme.Text.mono)
                                .foregroundStyle(MiloTheme.mutedStrong)
                                .padding(.top, MiloTheme.Space.one)
                        }
                    }
                }
            }
            .padding(MiloTheme.Space.three)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .miloGlassCard(radius: MiloTheme.Radius.md)
        .marksSidewaysDrag()
        .padding(.leading, 22)
    }

    private func diffRuns(_ lines: [ChangeLine]) -> [(kind: String, lines: [ChangeLine])] {
        var runs: [(kind: String, lines: [ChangeLine])] = []
        for line in lines {
            if runs.last?.kind == line.kind {
                runs[runs.count - 1].lines.append(line)
            } else {
                runs.append((kind: line.kind, lines: [line]))
            }
        }
        return runs
    }

    /// The call's input and output share one full-width transcript, with the output quiet.
    private func toolDetailBody(input: String?, output: String?) -> some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            if let input, !input.isEmpty {
                Text(isShellCommand ? "$ \(input)" : input)
                    .foregroundStyle(MiloTheme.foreground)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let output, !output.isEmpty {
                Text(output)
                    .foregroundStyle(MiloTheme.mutedStrong)
                    .fixedSize(horizontal: false, vertical: true)
            } else if running {
                Text("Tool is still running.")
                    .foregroundStyle(MiloTheme.mutedStrong)
            } else if input == nil || input?.isEmpty == true {
                Text("No output is available.")
                    .foregroundStyle(MiloTheme.mutedStrong)
            }
        }
        .font(MiloTheme.Text.mono)
        .textSelection(.enabled)
        .padding(MiloTheme.Space.three)
        .frame(maxWidth: .infinity, alignment: .leading)
        .miloGlassCard(radius: MiloTheme.Radius.md)
        .marksSidewaysDrag()
    }

    private var isShellCommand: Bool { tool.name == "shell_command" }

    private func readInputField(_ key: String) -> String? {
        guard let input = tool.input, !input.isEmpty else { return nil }
        for line in input.split(separator: "\n", omittingEmptySubsequences: false) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("\(key):") {
                let value = trimmed.dropFirst(key.count + 1).trimmingCharacters(in: .whitespaces)
                if !value.isEmpty { return value }
            }
        }
        return nil
    }

    private func resolveTaskBot(id explicitId: String?, name rawName: String) -> (avatar: CrewAvatarModel, name: String) {
        let trimmedId = explicitId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = (trimmedId?.isEmpty == false) ? trimmedId : nil
        if let id, let matched = model.crewBots.first(where: { $0.id == id }) {
            return (CrewAvatarModel.resolved(wire: matched.avatar, id: matched.id, name: matched.name), matched.name)
        }
        let target = rawName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalizedHandle = target.hasPrefix("@") ? String(target.drop(while: { $0 == "@" })) : target
        if let matched = model.crewBots.first(where: {
            $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == target
        }) ?? model.crewBots.first(where: {
            guard let handle = $0.handle else { return false }
            return handle.lowercased() == normalizedHandle
        }) {
            return (CrewAvatarModel.resolved(wire: matched.avatar, id: matched.id, name: matched.name), matched.name)
        }
        return (.fromSeed(id: id ?? rawName, name: rawName), rawName)
    }

    private var taskBotInfo: (avatar: CrewAvatarModel, name: String)? {
        guard tool.name == "task" else { return nil }
        let inputBotId = readInputField("botId")
        if let result = tool.result, result.hasPrefix("Crew bot ") {
            let rest = String(result.dropFirst(9))
            let header = rest.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? rest
            for suffix in [":", " was stopped."] {
                if let range = header.range(of: suffix, options: .backwards) ?? (header.hasSuffix(" was stopped") ? header.range(of: " was stopped", options: .backwards) : nil) {
                    let prefix = String(header[..<range.lowerBound])
                    if let open = prefix.lastIndex(of: "("),
                       let close = prefix.lastIndex(of: ")"),
                       open < close,
                       close == prefix.index(before: prefix.endIndex) {
                        let botName = String(prefix[..<open]).trimmingCharacters(in: .whitespaces)
                        let botId = String(prefix[prefix.index(after: open)..<close]).trimmingCharacters(in: .whitespaces)
                        if !botName.isEmpty { return resolveTaskBot(id: botId.isEmpty ? inputBotId : botId, name: botName) }
                    }
                    let botName = prefix.trimmingCharacters(in: .whitespaces)
                    if !botName.isEmpty { return resolveTaskBot(id: inputBotId, name: botName) }
                }
            }
        }
        if let inputName = readInputField("name") {
            return resolveTaskBot(id: inputBotId, name: inputName)
        }
        let stripped = tool.text.replacingOccurrences(of: "^Task\\s+", with: "", options: .regularExpression)
        let botName = stripped.components(separatedBy: " · ").first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return botName.isEmpty ? nil : resolveTaskBot(id: inputBotId, name: botName)
    }

    private var routineCreateInfo: RoutineCreateInfo? {
        guard tool.name == "routine" else { return nil }
        let action = readInputField("action")?.lowercased()
        let parsedResult = Self.parseCreatedRoutineResult(
            tool.result,
            currentSessionId: model.sessionId,
            sessions: model.sessions
        )
        if parsedResult == nil, let action, action != "create" {
            return nil
        }
        let inputName = readInputField("name")
        let strippedText = tool.text
            .replacingOccurrences(of: "^Routine\\s+(?:create\\s+)?", with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        var name = (parsedResult?.name ?? inputName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty && !strippedText.isEmpty && strippedText.caseInsensitiveCompare("create") != .orderedSame {
            name = strippedText
        }
        if name.isEmpty { name = "New routine" }

        let details = parsedResult?.details ?? Self.buildRoutineInputDetails(
            readField: readInputField,
            currentSessionId: model.sessionId,
            sessions: model.sessions
        )
        let summaryParts = [
            details.schedule,
            details.nextRun.map { "next \($0)" },
            details.destination,
        ].compactMap { $0 }

        return RoutineCreateInfo(
            name: name,
            summary: summaryParts.joined(separator: " · "),
            schedule: details.schedule,
            nextRun: details.nextRun,
            destination: details.destination,
            allow: details.allow,
            silentNote: details.silentNote,
            limitNote: details.limitNote,
            prompt: readMultilineInputField("prompt"),
            routineId: details.routineId
        )
    }

    private func readMultilineInputField(_ key: String) -> String? {
        guard let input = tool.input, !input.isEmpty else { return nil }
        let lines = input.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        for index in lines.indices {
            let trimmed = lines[index].trimmingCharacters(in: .whitespaces)
            guard trimmed.hasPrefix("\(key):") else { continue }
            let inline = String(trimmed.dropFirst(key.count + 1)).trimmingCharacters(in: .whitespaces)
            if !inline.isEmpty { return inline }
            var block: [String] = []
            for nextIndex in (index + 1)..<lines.count {
                let next = lines[nextIndex]
                if next.range(of: #"^[A-Za-z0-9_]+:\s*"#, options: .regularExpression) != nil && !next.hasPrefix("  ") {
                    break
                }
                block.append(next.hasPrefix("  ") ? String(next.dropFirst(2)) : next)
            }
            let joined = block.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            return joined.isEmpty ? nil : joined
        }
        return nil
    }

    private struct RoutineDetails {
        var schedule: String?
        var nextRun: String?
        var destination: String?
        var allow: String?
        var silentNote: String?
        var limitNote: String?
        var routineId: String?
    }

    private static func formatRoutineNextRun(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let parser = DateFormatter()
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.dateFormat = "yyyy-MM-dd HH:mm"
        guard let date = parser.date(from: trimmed) else { return trimmed }

        let clock = DateFormatter()
        clock.locale = Locale(identifier: "en_US_POSIX")
        clock.dateFormat = "HH:mm"
        let time = clock.string(from: date)

        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return "Today, \(time)" }
        if calendar.isDateInTomorrow(date) { return "Tomorrow, \(time)" }
        if calendar.isDateInYesterday(date) { return "Yesterday, \(time)" }

        let day = DateFormatter()
        day.locale = Locale(identifier: "en_US_POSIX")
        day.dateFormat = "dd/MM/yyyy"
        return "\(day.string(from: date)), \(time)"
    }

    private static func formatRoutineDestination(
        _ raw: String,
        currentSessionId: String,
        sessions: [SessionSummary]
    ) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return "" }
        if trimmed.caseInsensitiveCompare("none") == .orderedSame
            || trimmed.caseInsensitiveCompare("Routines screen only") == .orderedSame {
            return "Routines screen only"
        }
        if let colon = trimmed.firstIndex(of: ":") {
            let gw = String(trimmed[..<colon]).lowercased()
            let id = String(trimmed[trimmed.index(after: colon)...]).trimmingCharacters(in: .whitespacesAndNewlines)
            if gw == "web" {
                if !id.isEmpty && id == currentSessionId { return "This session" }
                if !id.isEmpty, let title = sessions.first(where: { $0.id == id })?.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                    return "Session · \(title)"
                }
                return "Session"
            }
            if gw == "telegram" { return id.isEmpty ? "Telegram" : "Telegram (\(id))" }
            if gw == "discord" { return id.isEmpty ? "Discord" : "Discord (\(id))" }
        }
        switch trimmed.lowercased() {
        case "web": return "This session"
        case "telegram": return "Telegram"
        case "discord": return "Discord"
        default: return trimmed
        }
    }

    private static func parseCreatedRoutineResult(
        _ raw: String?,
        currentSessionId: String,
        sessions: [SessionSummary]
    ) -> (name: String, details: RoutineDetails)? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              trimmed.hasPrefix("Created routine \"") else {
            return nil
        }
        let afterPrefix = String(trimmed.dropFirst("Created routine \"".count))
        guard let closeQuote = afterPrefix.range(of: "\" — ") else { return nil }
        let name = String(afterPrefix[..<closeQuote.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        var body = String(afterPrefix[closeQuote.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        var details = RoutineDetails()

        if let idRange = body.range(of: #"\s+Id ([a-z0-9-]+);[\s\S]*$"#, options: [.regularExpression, .caseInsensitive]) {
            let matched = String(body[idRange])
            if let semi = matched.firstIndex(of: ";") {
                let idPart = matched[..<semi].trimmingCharacters(in: .whitespacesAndNewlines)
                if idPart.lowercased().hasPrefix("id ") {
                    details.routineId = String(idPart.dropFirst(3)).trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
            body = String(body[..<idRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        if let silentRange = body.range(of: #"\.\s*(Stays silent when there is nothing to report)\.?$"#, options: [.regularExpression, .caseInsensitive]) {
            let note = String(body[silentRange])
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .trimmingCharacters(in: CharacterSet(charactersIn: "."))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            details.silentNote = note
            body = String(body[..<silentRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        if let limitRange = body.range(of: #"\.\s*(It stops itself after [^.]+)\.?$"#, options: [.regularExpression, .caseInsensitive]) {
            let note = String(body[limitRange])
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .trimmingCharacters(in: CharacterSet(charactersIn: "."))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            details.limitNote = note
            body = String(body[..<limitRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        if body.hasSuffix(".") { body.removeLast() }
        body = body.trimmingCharacters(in: .whitespacesAndNewlines)

        if let allowRange = body.range(of: #",\s*may use ([^.]+)$"#, options: [.regularExpression, .caseInsensitive]) {
            let allowPart = String(body[allowRange])
            if let useRange = allowPart.range(of: "may use ", options: .caseInsensitive) {
                details.allow = String(allowPart[useRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            body = String(body[..<allowRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        if let deliveredRange = body.range(of: #",\s*delivered to .+$"#, options: [.regularExpression, .caseInsensitive]) {
            let deliveredPart = String(body[deliveredRange])
            if let toRange = deliveredPart.range(of: "delivered to ", options: .caseInsensitive) {
                details.destination = formatRoutineDestination(
                    String(deliveredPart[toRange.upperBound...]),
                    currentSessionId: currentSessionId,
                    sessions: sessions
                )
            }
            body = String(body[..<deliveredRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        if let nextRange = body.range(of: #",\s*next .+$"#, options: [.regularExpression, .caseInsensitive]) {
            let nextPart = String(body[nextRange])
            if let prefixRange = nextPart.range(of: "next ", options: .caseInsensitive) {
                details.nextRun = formatRoutineNextRun(String(nextPart[prefixRange.upperBound...]))
            }
            body = String(body[..<nextRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        if !body.isEmpty {
            details.schedule = body
        }
        return (name: name, details: details)
    }

    private static func buildRoutineInputDetails(
        readField: (String) -> String?,
        currentSessionId: String,
        sessions: [SessionSummary]
    ) -> RoutineDetails {
        var scheduleParts: [String] = []
        if let every = readField("every") {
            scheduleParts.append("Every \(every)")
        } else if let at = readField("at") {
            scheduleParts.append("At \(at)")
        }
        if let days = readField("days") { scheduleParts.append(days) }
        if let dayOfMonth = readField("dayOfMonth") { scheduleParts.append("day \(dayOfMonth)") }
        if let month = readField("month") { scheduleParts.append(month) }

        return RoutineDetails(
            schedule: scheduleParts.isEmpty ? nil : scheduleParts.joined(separator: ", "),
            nextRun: nil,
            destination: readField("gateway").map {
                formatRoutineDestination($0, currentSessionId: currentSessionId, sessions: sessions)
            },
            allow: readField("allow"),
            silentNote: readField("silent") == "true" ? "Stays silent when there is nothing to report" : nil,
            limitNote: readField("limit").map { "Stops after \($0) runs" },
            routineId: nil
        )
    }

    private func taskSubtitle(botName: String) -> String {
        let stripped = tool.text
            .replacingOccurrences(of: "^Task\\s+", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let separator = stripped.range(of: " · ") {
            let after = String(stripped[separator.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !after.isEmpty { return after }
        }
        if !stripped.isEmpty, stripped.caseInsensitiveCompare(botName) != .orderedSame {
            return stripped
        }
        return readInputField("goal") ?? readInputField("task") ?? ""
    }

    /// Whether there is anything under the call to open: the lines it changed, or what it
    /// came back with. A call that wrote draws the change, because the sentence the tool
    /// returned about it says less than the lines do.
    private var hasDetail: Bool {
        if let input = tool.input, !input.isEmpty { return true }
        if let change = tool.change, !change.isEmpty { return true }
        if tool.preview != nil { return true }
        if let images = tool.images, !images.isEmpty { return true }
        return !(tool.result?.isEmpty ?? true)
    }

    /// A running call can be opened before its result arrives; keep it open afterward
    /// so the result replaces the running message in place.
    private var canOpen: Bool { hasDetail || running || showingResult }

    private var detailLabel: String {
        tool.change?.isEmpty == false ? "Show the change" : "Show the tool result"
    }

    private var detailHiddenLabel: String {
        tool.change?.isEmpty == false ? "Hide the change" : "Hide the tool result"
    }

    private var totals: (additions: Int, deletions: Int) {
        var additions = 0
        var deletions = 0
        for file in tool.change ?? [] {
            additions += file.additions
            deletions += file.deletions
        }
        return (additions, deletions)
    }

    /// The whole line, for the sweep to travel along: the name and its value in one
    /// string, as the server drew it.
    private var wholeLine: String { tool.text.isEmpty ? ToolIcons.label(tool.name) : tool.text }

    /// The line the server drew is the display label and its value in one string;
    /// splitting on the display label keeps the verb intact when a long path truncates.
    private var name: String {
        let display = ToolIcons.label(tool.name)
        if tool.text.isEmpty { return display }
        if isShellCommand && tool.text != display { return tool.text }
        if tool.text == display || tool.text.hasPrefix("\(display) ") { return display }
        return tool.text
    }

    private var value: String {
        let display = ToolIcons.label(tool.name)
        if isShellCommand && tool.text != display { return "" }
        guard tool.text.hasPrefix("\(display) ") else { return "" }
        return String(tool.text.dropFirst(display.count + 1)).trimmingCharacters(in: .whitespaces)
    }

    private var failed: Bool { tool.state == "failed" }

    private var running: Bool { tool.state == "running" }

    private var state: Color {
        switch tool.state {
        case "running": return MiloTheme.accent
        case "failed": return MiloTheme.danger
        default: return MiloTheme.muted
        }
    }
}

struct RoutineCreateInfo {
    let name: String
    let summary: String
    let schedule: String?
    let nextRun: String?
    let destination: String?
    let allow: String?
    let silentNote: String?
    let limitNote: String?
    let prompt: String?
    let routineId: String?

    var fields: [(label: String, value: String, mono: Bool)] {
        var rows: [(label: String, value: String, mono: Bool)] = []
        if let schedule { rows.append(("Schedule", schedule, false)) }
        if let nextRun { rows.append(("Next run", nextRun, false)) }
        if let destination { rows.append(("Deliver to", destination, false)) }
        if let allow { rows.append(("Allowed tools", allow, false)) }
        if let silentNote { rows.append(("Mode", silentNote, false)) }
        if let limitNote { rows.append(("Limit", limitNote, false)) }
        if let routineId { rows.append(("ID", routineId, true)) }
        return rows
    }
}

/// Detail drawer for a newly created routine opened from a `ToolRow` glass card.
private struct RoutineCreateDetailSheet: View {
    let tool: ToolMark
    let routine: RoutineCreateInfo
    @Environment(\.dismiss) private var dismiss

    private var running: Bool { tool.state == "running" }
    private var failed: Bool { tool.state == "failed" }

    var body: some View {
        DetailSheet {
            VStack(alignment: .leading, spacing: MiloTheme.Space.five) {
                HStack(alignment: .center, spacing: MiloTheme.Space.three) {
                    let tone = failed ? MiloTheme.danger : MiloTheme.accent
                    Circle()
                        .fill(tone.opacity(0.16))
                        .frame(width: 44, height: 44)
                        .overlay {
                            Image(systemName: ToolIcons.symbol("routine"))
                                .font(.system(size: 19, weight: .semibold))
                                .foregroundStyle(tone)
                        }
                    VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                        Text(routine.name)
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        statusBadge
                    }
                    Spacer(minLength: MiloTheme.Space.two)
                    MiloIconButton(systemName: "xmark", size: 15, span: 38, glass: true) {
                        dismiss()
                    }
                    .accessibilityLabel("Close")
                }

                let fields = routine.fields
                if !fields.isEmpty {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Details")
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                            .padding(.horizontal, MiloTheme.Space.one)

                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(fields.enumerated()), id: \.offset) { index, field in
                                if index > 0 {
                                    Divider()
                                        .padding(.vertical, MiloTheme.Space.two)
                                }
                                HStack(alignment: .firstTextBaseline, spacing: MiloTheme.Space.three) {
                                    Text(field.label)
                                        .font(MiloTheme.Text.small.weight(.medium))
                                        .foregroundStyle(MiloTheme.muted)
                                        .frame(minWidth: 88, alignment: .leading)
                                    Text(field.value)
                                        .font(field.mono ? MiloTheme.Text.mono : MiloTheme.Text.body)
                                        .foregroundStyle(field.mono ? MiloTheme.mutedStrong : MiloTheme.foreground)
                                        .textSelection(.enabled)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(MiloTheme.Space.four)
                        .miloGlassCard(radius: MiloTheme.Radius.xl)
                    }
                }

                if let prompt = routine.prompt {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Prompt")
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                            .padding(.horizontal, MiloTheme.Space.one)

                        Prose(text: prompt)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(MiloTheme.Space.four)
                            .miloGlassCard(radius: MiloTheme.Radius.xl)
                    }
                }

                if failed, let output = tool.result?.trimmingCharacters(in: .whitespacesAndNewlines), !output.isEmpty {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Error")
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(MiloTheme.danger)
                            .padding(.horizontal, MiloTheme.Space.one)

                        Prose(text: output)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(MiloTheme.Space.four)
                            .miloGlassCard(radius: MiloTheme.Radius.xl)
                    }
                }
            }
        }
    }

    private var statusBadge: some View {
        let tone = failed ? MiloTheme.danger : (running ? MiloTheme.accent : MiloTheme.success)
        let label = failed ? "Failed" : (running ? "Creating" : "Scheduled")
        return HStack(spacing: MiloTheme.Space.one) {
            Circle()
                .fill(tone)
                .frame(width: 7, height: 7)
            Text(label)
                .font(MiloTheme.Text.small.weight(.semibold))
                .foregroundStyle(tone)
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.vertical, MiloTheme.Space.one)
        .background(tone.opacity(0.14), in: Capsule())
    }
}

/// Detail drawer for a delegated Crew bot/subagent task opened from a `ToolRow` card.
private struct TaskBotDetailSheet: View {
    let tool: ToolMark
    let botAvatar: CrewAvatarModel
    let botName: String
    let subtitle: String
    @Environment(\.dismiss) private var dismiss

    private var running: Bool { tool.state == "running" }
    private var failed: Bool { tool.state == "failed" }

    var body: some View {
        DetailSheet {
            VStack(alignment: .leading, spacing: MiloTheme.Space.five) {
                HStack(alignment: .center, spacing: MiloTheme.Space.three) {
                    CrewBotAvatar(avatar: botAvatar, state: tool.state, size: 44, animated: running)
                    VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                        Text(botName)
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        statusBadge
                    }
                    Spacer(minLength: MiloTheme.Space.two)
                    MiloIconButton(systemName: "xmark", size: 15, span: 38, glass: true) {
                        dismiss()
                    }
                    .accessibilityLabel("Close")
                }

                if let parsed = parsedInput {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Task")
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                            .padding(.horizontal, MiloTheme.Space.one)

                        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                            if let title = parsed.title {
                                Text(title)
                                    .font(MiloTheme.Text.body.weight(.semibold))
                                    .foregroundStyle(MiloTheme.foreground)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            if let prompt = parsed.prompt {
                                Prose(text: prompt)
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            if !parsed.extras.isEmpty {
                                VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                                    ForEach(Array(parsed.extras.enumerated()), id: \.offset) { _, extra in
                                        HStack(alignment: .firstTextBaseline, spacing: MiloTheme.Space.two) {
                                            Text(extra.key)
                                                .font(MiloTheme.Text.small.weight(.medium))
                                                .foregroundStyle(MiloTheme.muted)
                                            Text(extra.value)
                                                .font(MiloTheme.Text.small)
                                                .foregroundStyle(MiloTheme.mutedStrong)
                                                .textSelection(.enabled)
                                                .fixedSize(horizontal: false, vertical: true)
                                        }
                                    }
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(MiloTheme.Space.four)
                        .miloGlassCard(radius: MiloTheme.Radius.xl)
                    }
                } else if let taskPrompt = displayedTaskText {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Task")
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                            .padding(.horizontal, MiloTheme.Space.one)

                        Prose(text: taskPrompt)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(MiloTheme.Space.four)
                            .miloGlassCard(radius: MiloTheme.Radius.xl)
                    }
                }

                VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                    Text("Response")
                        .font(MiloTheme.Text.small.weight(.semibold))
                        .foregroundStyle(MiloTheme.muted)
                        .padding(.horizontal, MiloTheme.Space.one)

                    Group {
                        if let output = cleanedOutput, !output.isEmpty {
                            Prose(text: output)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        } else if running {
                            Glare(text: "Working on this task…", font: MiloTheme.Text.body, tone: MiloTheme.mutedStrong)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        } else {
                            Text("No output is available.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(MiloTheme.Space.four)
                    .miloGlassCard(radius: MiloTheme.Radius.xl)
                }

                if let preview = tool.preview {
                    ToolPreviewView(preview: preview, callId: tool.callId)
                }
            }
        }
    }

    private var statusBadge: some View {
        let tone = failed ? MiloTheme.danger : (running ? MiloTheme.accent : MiloTheme.success)
        let label = failed ? "Failed" : (running ? "Running" : "Completed")
        return HStack(spacing: MiloTheme.Space.one) {
            Circle()
                .fill(tone)
                .frame(width: 7, height: 7)
            Text(label)
                .font(MiloTheme.Text.small.weight(.semibold))
                .foregroundStyle(tone)
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.vertical, MiloTheme.Space.one)
        .background(tone.opacity(0.14), in: Capsule())
    }

    private struct ParsedTaskInput {
        var title: String?
        var prompt: String?
        var extras: [(key: String, value: String)]
    }

    private var parsedInput: ParsedTaskInput? {
        Self.parseTaskInput(tool.input, fallbackTitle: subtitle)
    }

    private static func parseTaskInput(_ raw: String?, fallbackTitle: String) -> ParsedTaskInput? {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        var entries: [(key: String, value: String)] = []
        var currentKey: String?
        var currentLines: [String] = []

        func flush() {
            guard let key = currentKey else { return }
            let joined = currentLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty {
                entries.append((key: key, value: joined))
            }
            currentKey = nil
            currentLines = []
        }

        for line in raw.split(separator: "\n", omittingEmptySubsequences: false).map(String.init) {
            let isIndented = line.hasPrefix(" ") || line.hasPrefix("\t")
            if !isIndented, let colon = line.firstIndex(of: ":") {
                let key = String(line[..<colon]).trimmingCharacters(in: .whitespaces)
                let afterColon = String(line[line.index(after: colon)...])
                let validKey = !key.isEmpty && !key.contains(where: \.isWhitespace)
                let validValueSeparator = afterColon.isEmpty || afterColon.hasPrefix(" ")
                if validKey && validValueSeparator {
                    flush()
                    currentKey = key
                    let inlineValue = afterColon.trimmingCharacters(in: .whitespaces)
                    if !inlineValue.isEmpty {
                        currentLines.append(inlineValue)
                    }
                    continue
                }
            }
            if currentKey != nil {
                if line.hasPrefix("  ") {
                    currentLines.append(String(line.dropFirst(2)))
                } else {
                    currentLines.append(line)
                }
            }
        }
        flush()

        guard !entries.isEmpty else { return nil }
        let knownTaskKeys: Set<String> = ["name", "botId", "description", "prompt", "goal", "task"]
        guard entries.contains(where: { knownTaskKeys.contains($0.key) }) else {
            return nil
        }

        var map: [String: String] = [:]
        for entry in entries where map[entry.key] == nil {
            map[entry.key] = entry.value
        }

        let trimmedFallback = fallbackTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = map["description"] ?? (trimmedFallback.isEmpty ? nil : trimmedFallback)
        let prompt = map["prompt"] ?? map["goal"] ?? map["task"]
        let finalPrompt = (prompt != nil && prompt == title) ? nil : prompt
        let extras = entries.filter { !knownTaskKeys.contains($0.key) }
        if title == nil && finalPrompt == nil && extras.isEmpty {
            return nil
        }
        return ParsedTaskInput(title: title, prompt: finalPrompt, extras: extras)
    }

    private var displayedTaskText: String? {
        let rawInput = tool.input?.trimmingCharacters(in: .whitespacesAndNewlines)
        if !subtitle.isEmpty {
            if let rawInput, !rawInput.isEmpty, rawInput != subtitle, rawInput.count > subtitle.count {
                return rawInput
            }
            return subtitle
        }
        return rawInput?.isEmpty == false ? rawInput : nil
    }

    private var cleanedOutput: String? {
        guard let result = tool.result?.trimmingCharacters(in: .whitespacesAndNewlines), !result.isEmpty else {
            return nil
        }
        // Strip the server's `Crew bot <Name> (<id>):` header line since the sheet header already identifies the bot.
        if result.hasPrefix("Crew bot "), let newline = result.firstIndex(of: "\n") {
            let firstLine = String(result[..<newline])
            if firstLine.hasSuffix(":") {
                let rest = String(result[result.index(after: newline)...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !rest.isEmpty { return rest }
            }
        }
        return result
    }
}

/// The project's checks, after a turn that wrote. One filled block, the verdict's
/// colour on the words — the same block the browser draws.
struct VerificationRow: View {
    let text: String
    let ok: Bool

    var body: some View {
        Text(text)
            .font(MiloTheme.Text.small)
            .foregroundStyle(ok ? MiloTheme.muted : MiloTheme.danger)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(MiloTheme.Space.four)
            .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
    }
}

struct TodoRow: View {
    let items: [TodoItem]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let animate = !reduceMotion && scenePhase == .active
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: MiloTheme.Space.two) {
                    Image(systemName: symbol(item.status))
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(mark(item.status))
                        .symbolEffect(.rotate, options: .repeating, isActive: animate && item.status == "in_progress")
                    Text(item.content)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(item.status == "completed" ? MiloTheme.mutedStrong : MiloTheme.foreground)
                        .strikethrough(item.status == "completed", color: MiloTheme.mutedStrong)
                }
            }
        }
        .padding(.horizontal, MiloTheme.Space.four)
        .padding(.vertical, MiloTheme.Space.three)
        .frame(maxWidth: .infinity, alignment: .leading)
        .miloGlassCard(radius: MiloTheme.Radius.lg)
    }

    private func symbol(_ status: String) -> String {
        switch status {
        case "completed": return "checkmark.circle.fill"
        case "in_progress": return "circle.dotted"
        default: return "circle"
        }
    }

    private func mark(_ status: String) -> Color {
        switch status {
        case "completed": return MiloTheme.success
        case "in_progress": return MiloTheme.accent
        default: return MiloTheme.mutedStrong
        }
    }
}

/// Fetches an ephemeral desktop screenshot thumbnail only while its tool row is expanded.
private struct ToolPreviewView: View {
    let preview: ToolPreviewRef
    let callId: String?

    @Environment(AppModel.self) private var model
    @State private var state: LoadState = .loading
    @Namespace private var zoom
    @State private var open = false

    private enum LoadState {
        case loading
        case ready(UIImage)
        case expired
        case decodeFailed
        case failed
    }

    var body: some View {
        Group {
            switch state {
            case .ready(let image):
                Button {
                    open = true
                } label: {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: 320, alignment: .leading)
                        .clipShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                }
                .buttonStyle(PressableStyle())
                .matchedTransitionSource(id: "picture", in: zoom)
                .accessibilityLabel("Desktop window preview")
                .accessibilityHint("Opens the picture to zoom")
                .fullScreenCover(isPresented: $open) {
                    PictureViewer(image: image, alt: "Desktop window preview")
                        .navigationTransition(.zoom(sourceID: "picture", in: zoom))
                        .presentationBackground(.clear)
                }
            case .expired:
                Text("Preview expired.")
                    .font(MiloTheme.Text.meta)
                    .foregroundStyle(MiloTheme.muted)
            case .decodeFailed:
                Text("Could not decode preview image.")
                    .font(MiloTheme.Text.meta)
                    .foregroundStyle(MiloTheme.muted)
            case .failed:
                Text("Preview unavailable.")
                    .font(MiloTheme.Text.meta)
                    .foregroundStyle(MiloTheme.muted)
            case .loading:
                Text("Loading preview…")
                    .font(MiloTheme.Text.meta)
                    .foregroundStyle(MiloTheme.muted)
            }
        }
        .task(id: preview.id) {
            await load()
        }
    }

    private func load() async {
        open = false
        state = .loading
        guard let callId, !callId.isEmpty else {
            state = .failed
            return
        }
        let result = await model.fetchToolPreview(id: preview.id, callId: callId)
        switch result {
        case .image(let data):
            if let image = UIImage(data: data) {
                state = .ready(image)
            } else {
                state = .decodeFailed
            }
        case .expired:
            state = .expired
        case .unavailable:
            state = .failed
        }
    }
}

/// Persisted images returned by a tool call (such as `view_image`), loaded only while its row is expanded.
private struct ToolImagesView: View {
    let items: [FrameAttachment]
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            ForEach(items) { item in
                if let url = model.attachmentURL(item.id) {
                    Picture(url: url, alt: item.name, maxWidth: .infinity, maxHeight: 320)
                } else {
                    Text("Image unavailable.")
                        .font(MiloTheme.Text.meta)
                        .foregroundStyle(MiloTheme.muted)
                }
            }
        }
    }
}
