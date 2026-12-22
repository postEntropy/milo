import SwiftUI

struct SessionRow: View, Equatable {
    let session: SessionSummary
    @Binding var renaming: String?
    let current: Bool
    var projectName: String? = nil
    let onOpen: () -> Void
    let onTraces: () -> Void

    nonisolated static func == (lhs: SessionRow, rhs: SessionRow) -> Bool {
        lhs.session == rhs.session
            && lhs.current == rhs.current
            && lhs.projectName == rhs.projectName
    }

    var body: some View {
        HStack(spacing: MiloTheme.Space.three) {
            if let bot = session.bot {
                CrewBotAvatar(
                    avatar: CrewAvatarModel.resolved(wire: bot.avatar, id: bot.id, name: bot.name),
                    size: 32
                )
            }
            VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                HStack(spacing: MiloTheme.Space.two) {
                    Text(session.label)
                        .font(MiloTheme.Text.base.weight(current ? .semibold : .regular))
                        .foregroundStyle(MiloTheme.foreground)
                        .lineLimit(1)
                    if let bot = session.bot {
                        Text(bot.name)
                            .font(MiloTheme.Text.meta.weight(.medium))
                            .foregroundStyle(MiloTheme.foreground2)
                            .lineLimit(1)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(MiloTheme.surfaceWarm, in: Capsule())
                            .overlay(Capsule().stroke(MiloTheme.borderSoft, lineWidth: 1))
                    }
                    if session.surface == "spotlight" {
                        Text("Spotlight")
                            .font(MiloTheme.Text.meta.weight(.medium))
                            .foregroundStyle(MiloTheme.accent)
                            .lineLimit(1)
                            .fixedSize()
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(MiloTheme.accent.opacity(0.16), in: Capsule())
                    }
                }
                HStack(spacing: MiloTheme.Space.two) {
                    Text(session.meta)
                        .font(MiloTheme.Text.meta.monospacedDigit())
                        .foregroundStyle(MiloTheme.muted)
                        .lineLimit(1)
                    if session.project != nil {
                        Text(projectName ?? "Folder")
                            .font(MiloTheme.Text.meta)
                            .foregroundStyle(MiloTheme.muted)
                            .lineLimit(1)
                    }
                }
            }
            Spacer(minLength: MiloTheme.Space.two)
            SessionMark(running: session.running, unread: session.unread)
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.vertical, MiloTheme.Space.three)
        .background {
            if current {
                RoundedRectangle(cornerRadius: MiloTheme.Radius.md).fill(MiloTheme.surfaceRaised)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
        .onTapGesture(perform: onOpen)
        .accessibilityAddTraits(.isButton)
        .accessibilityAddTraits(current ? .isSelected : [])
        .sessionMenu(session, renaming: $renaming, onTraces: onTraces)
    }

}

extension SessionSummary {
    /// What a row says under the name: how much has been said and when — the browser's
    /// own `sessionMeta`, on the phone. A session nobody has spoken in yet has no count
    /// to give, so it says only when it was made.
    var meta: String {
        let when = RelativeTime.when(updatedAt)
        guard messageCount > 0 else { return when }
        return "\(messageCount) \(messageCount == 1 ? "message" : "messages") · \(when)"
    }
}

/**
 The controls a session answers to, wherever they are offered: the press on its own row
 in the drawer, and the dots beside the new-session control in the session's own header.
 One declaration, so the two cannot drift — and the browser's own, in the browser's own
 order.
 */
@ViewBuilder
func sessionActions(
    onRename: @escaping () -> Void,
    onTraces: @escaping () -> Void,
    onExport: (() -> Void)?,
    onCopy: @escaping () -> Void,
    onDelete: @escaping () -> Void
) -> some View {
    menuItem("Rename", "character.cursor.ibeam", action: onRename)
    menuItem("Traces", "waveform.path.ecg", action: onTraces)
    if let onExport {
        menuItem("Export", "arrow.down.doc", action: onExport)
    }
    menuItem("Copy ID", "doc.on.doc", action: onCopy)
    // A destructive line: the menu draws its words in the platform's own red, and the mark
    // beside them wears whatever tone the line is told — so it is told that same red, since
    // the accent it would otherwise take makes the trash the loudest thing on the row.
    Button(role: .destructive, action: onDelete) { Label("Delete", systemImage: "trash") }
        .tint(Color(.systemRed))
}

/**
 Holding a session, wherever a list draws one: the press keeps the row, the row lifts into
 a card, and the actions are laid under it. One declaration, so the drawer and a project's
 own page offer the same four under the same press — and the card that rises is the same
 card.

 Two things this has to live with, both of them the platform's:

 - The card is drawn once, as it is lifted. So the session's last words cannot be read
   when the finger lands: they are read before it, as the row comes up (and again when the
   session moves) — a short, local read against the list the row is already in.
 - The long press has to reach the platform, which is why what this is attached to is not
   a `Button`: a `ButtonStyle` takes the press for its own animation, and the card is then
   never raised at all.
 */
extension View {
    func sessionMenu(_ session: SessionSummary, renaming: Binding<String?>, onTraces: @escaping () -> Void) -> some View {
        modifier(SessionMenu(session: session, renaming: renaming, onTraces: onTraces))
    }
}

private struct SessionMenu: ViewModifier {
    let session: SessionSummary
    @Binding var renaming: String?
    let onTraces: () -> Void

    /// Where the session left off. Nil until the read lands; the reason when it could not
    /// be made.
    @State private var peek: [PeekLine]?
    @State private var peekError: String?
    @State private var deleting = false

    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content
            // Read as the row comes up, and read again whenever the session moves.
            .sessionDelete(session.id, isPresented: $deleting)
            .task(id: session.updatedAt) { await read() }
            .contextMenu {
                sessionActions(
                    onRename: { renaming = session.id },
                    onTraces: onTraces,
                    onExport: { Task { await model.export(session.id) } },
                    onCopy: { model.copyId(session.id) },
                    onDelete: { deleting = true }
                )
            } preview: {
                SessionPeek(session: session, lines: peek, error: peekError)
            }
    }

    /// Where the session left off. A read that fails is kept as the reason: a card that
    /// went quiet about it would read as a session with nothing in it. A session nobody has
    /// said anything in is answered without asking the daemon at all.
    private func read() async {
        guard session.messageCount > 0 else {
            peek = []
            peekError = nil
            return
        }
        do {
            peek = try await model.peek(session.id)
            peekError = nil
        } catch {
            peek = []
            peekError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }
}

/**
 A session, held: what rises under the finger while its actions rest below it. The row it
 was lifted from is drawn in whatever surface that row sits on — clear in the drawer, a
 filled card on a project's page — so the lifted one is drawn here as a card of its own,
 and the peek is a card on both surfaces rather than floating words on one of them.

 It carries the session itself, not just its name: the last few things said, drawn the way
 the chat draws the two sides — the person on their own fill, Milo in prose — so a peek
 answers what a peek is asked, which is where this conversation left off.
 */
struct SessionPeek: View {
    let session: SessionSummary
    /// Where the session left off, oldest first. Nil until the read lands.
    let lines: [PeekLine]?
    /// Why there is nothing to draw, when the read could not be made.
    let error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
            VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                HStack(spacing: MiloTheme.Space.two) {
                    // The card wears the row's own mark.
                    SessionMark(running: session.running, unread: session.unread)
                    Text(session.label)
                        .font(MiloTheme.Text.body.weight(.medium))
                        .foregroundStyle(MiloTheme.foreground)
                        .lineLimit(1)
                }
                Text(session.meta)
                    .font(MiloTheme.Text.small.monospacedDigit())
                    .foregroundStyle(MiloTheme.muted)
            }

            if let error {
                Text(error)
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.danger)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            } else if let lines {
                if lines.isEmpty {
                    Text("Nothing has been said in this one yet.")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                } else {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                            said(line)
                        }
                    }
                }
            }
        }
        .padding(MiloTheme.Space.four)
        .frame(width: Self.width, alignment: .leading)
        .background(MiloTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
    }

    /// One thing said: the person's own words wear the fill their message wears in the
    /// chat, on the side of the card the chat puts them on, and Milo's are prose. The words
    /// arrive already cut to what a card holds; three lines each is what is left of that
    /// cut on a card this size.
    private func said(_ line: PeekLine) -> some View {
        Text(line.text)
            .font(MiloTheme.Text.base)
            .foregroundStyle(line.fromPerson ? MiloTheme.accentOn : MiloTheme.foreground)
            .lineLimit(3)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, line.fromPerson ? MiloTheme.Space.three : 0)
            .padding(.vertical, line.fromPerson ? MiloTheme.Space.two : 0)
            .background(
                line.fromPerson ? MiloTheme.accent : .clear,
                in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg)
            )
            .frame(maxWidth: .infinity, alignment: line.fromPerson ? .trailing : .leading)
    }

    /// One width rather than the row's: the drawer's column and a project's page are two
    /// different widths, and a card that changed size with the screen it was opened on
    /// would be two cards. This is the width the drawer's own rows come to.
    private static let width: CGFloat = 276
}

/**
 The way back to the sessions, wherever there is one: the drawer belongs to the chat, but
 every screen the card can show reaches it through this same control, so the mark, the
 material and the words cannot drift between them.
 */
struct SessionsButton: View {
    let action: () -> Void
    /// Whether the platform's own bar already draws the control's surface. A toolbar item
    /// sits inside the bar's glass, and a glass of its own under that is two capsules for
    /// one button — so there the mark is drawn bare and the bar's material is what it wears.
    var inToolbar = false

    var body: some View {
        if inToolbar {
            Button(action: action) { mark }
                .tint(MiloTheme.foreground)
                .accessibilityLabel("Sessions")
        } else {
            Button(action: action) { mark }
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .controlSize(.regular)
                .tint(MiloTheme.foreground)
                .accessibilityLabel("Sessions")
        }
    }

    private var mark: some View {
        Image(systemName: "sidebar.left")
            .font(.system(size: 19, weight: .semibold))
            .foregroundStyle(MiloTheme.foreground)
            .frame(width: 30, height: 30)
    }
}

/**
 How the socket's state is worn on a screen's own line: the mark and the tone, read off the
 state so the words and what they are drawn in cannot come apart. A wait — reaching for the
 daemon, reconnecting to it — is the warning a transient thing wears and keeps the app's
 sweeping indicator; a state the daemon itself gave, a refusal or a frame this app cannot
 read, is the danger that needs the person's hand and is drawn settled.
 */
extension MiloClient.State {
    var tone: Color {
        switch self {
        case .refused, .unreadable: return MiloTheme.danger
        case .connecting, .offline: return MiloTheme.danger
        case .online, .idle: return MiloTheme.muted
        }
    }

    /// One mark for the whole wait: the socket still being worked at. It does not change as
    /// the outage passes between connecting and offline, so the pill cannot flicker a mark
    /// while the thumb is only watching it retry.
    var symbol: String {
        switch self {
        case .refused, .unreadable: return "exclamationmark.triangle.fill"
        default: return "arrow.triangle.2.circlepath"
        }
    }

    /// Whether the socket is still working at it — what decides between the app's own sweep
    /// and a line that is simply there to read.
    var waiting: Bool {
        switch self {
        case .connecting, .offline: return true
        default: return false
        }
    }

    var headline: String {
        switch self {
        case .connecting: return "Connecting to Milo"
        case .offline: return "Reconnecting to Milo"
        case .refused: return "Connection refused"
        case .unreadable: return "Incompatible daemon"
        case .online: return "Connected"
        case .idle: return "Not connected"
        }
    }

    var detail: String {
        switch self {
        case .connecting, .offline: return "Milo may still be working on the server."
        case .refused(let reason): return reason
        case .unreadable: return wording
        case .online, .idle: return wording
        }
    }
}

/**
 What a screen says about the socket, worn the way every control here is made — the
 platform's own glass, tinted with the tone of the state — so the line reads as part of the
 surface rather than a bare sentence dropped over the page.
 */
struct ConnectionPill: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if model.connectionLine != nil {
            let state = model.connection
            let tone = state.tone
            HStack(spacing: MiloTheme.Space.three) {
                Image(systemName: state.symbol)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                    .symbolEffect(.rotate, options: .repeating, isActive: state.waiting)
                    .frame(width: 34, height: 34)
                    .background(tone.gradient, in: Circle())

                VStack(alignment: .leading, spacing: 2) {
                    Text(state.headline)
                        .font(MiloTheme.Text.base.weight(.semibold))
                        .foregroundStyle(MiloTheme.foreground)
                        .lineLimit(1)
                    Text(state.detail)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.mutedStrong)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    model.reconnect()
                } label: {
                    Text("Reconnect")
                        .font(MiloTheme.Text.small.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, MiloTheme.Space.three + 2)
                        .padding(.vertical, MiloTheme.Space.two)
                        .background(tone, in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(PressableStyle())
            }
            .padding(.horizontal, MiloTheme.Space.four)
            .padding(.vertical, MiloTheme.Space.three)
            .frame(maxWidth: 620)
            .glassEffect(.regular.tint(tone.opacity(0.22)), in: RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))
            .shadow(color: tone.opacity(0.14), radius: 12, y: 4)
            .padding(.top, MiloTheme.Space.two)
            .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
        }
    }
}

/**
 Renaming, wherever it is asked for: one alert, one starting point, one call. Presented
 with the id of the session to rename, nil for none, so a surface only has to name one.
 */
struct SessionRename: ViewModifier {
    @Environment(AppModel.self) private var model
    @Binding var id: String?
    @State private var draft = ""

    func body(content: Content) -> some View {
        content
            .alert("Rename session", isPresented: showing) {
                TextField("Name", text: $draft)
                Button("Save") {
                    if let id { Task { await model.rename(id, to: draft) } }
                    id = nil
                }
                Button("Cancel", role: .cancel) { id = nil }
            }
            // Seeded as the alert opens: the words the session already goes by, or the
            // ones it opened with — the browser's own starting point, and never the
            // label a row shows, which stands in words for a session that has none. A
            // session the list has not caught up with leaves the field empty rather
            // than holding what the last rename left in it.
            .onChange(of: id) { _, named in
                guard let named else { return }
                let session = model.sessions.first { $0.id == named }
                draft = session?.title ?? session?.preview ?? ""
            }
    }

    private var showing: Binding<Bool> {
        Binding(get: { id != nil }, set: { if !$0 { id = nil } })
    }
}

extension View {
    /// Lets a surface offer renaming by naming the session, and hold nothing else.
    func sessionRename(_ id: Binding<String?>) -> some View {
        modifier(SessionRename(id: id))
    }
}


/// The same delete confirmation wherever a Session offers its menu.
private struct SessionDeletion: ViewModifier {
    let id: String
    @Binding var isPresented: Bool
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        let session = isPresented ? model.sessions.first { $0.id == id } : nil
        let name = session?.title ?? session?.preview ?? id
        content.confirmationDialog(
            "Delete Session “\(name)”?",
            isPresented: $isPresented,
            titleVisibility: .visible
        ) {
            Button("Delete Session", role: .destructive) {
                isPresented = false
                Task { await model.delete(id) }
            }
            Button("Cancel", role: .cancel) { isPresented = false }
        } message: {
            Text("This removes the Session from Milo. It cannot be restored here.")
        }
    }
}

extension View {
    func sessionDelete(_ id: String, isPresented: Binding<Bool>) -> some View {
        modifier(SessionDeletion(id: id, isPresented: isPresented))
    }
}

/// Shared floating notice pill for `AppModel.note` across Chat, Hub, pinned tabs, and Settings.
struct MiloNoteToast: View {
    var edge: VerticalEdge = .top
    var padding: CGFloat = MiloTheme.Space.two
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var displayedNote: AppModel.Note?
    @State private var isVisible = false
    @State private var dragOffset: CGFloat = 0
    @State private var clearTask: Task<Void, Never>?
    @State private var dismissTask: Task<Void, Never>?

    var body: some View {
        ZStack {
            if let note = displayedNote {
                HStack(spacing: 0) {
                    Spacer(minLength: MiloTheme.margin)
                    HStack(alignment: .center, spacing: MiloTheme.Space.three) {
                        Image(systemName: note.failed ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                            .font(MiloTheme.Text.body)
                            .foregroundStyle(note.failed ? MiloTheme.danger : MiloTheme.success)
                        Text(note.text)
                            .font(MiloTheme.Text.body)
                            .foregroundStyle(note.failed ? MiloTheme.danger : MiloTheme.foreground)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                        Button {
                            model.dismissNote()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(MiloTheme.muted)
                                .frame(width: 26, height: 26)
                                .contentShape(Rectangle())
                        }
                        .accessibilityLabel("Dismiss")
                    }
                    .padding(.horizontal, MiloTheme.Space.four)
                    .padding(.vertical, MiloTheme.Space.three)
                    .glassEffect(.regular, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))
                    .compositingGroup()
                    .scaleEffect(
                        isVisible ? 1 : (reduceMotion ? 1 : 0.92),
                        anchor: edge == .top ? .top : .bottom
                    )
                    .offset(y: dragOffset + (isVisible || reduceMotion ? 0 : (edge == .top ? -12 : 16)))
                    .opacity(isVisible ? 1 : 0)
                    .gesture(dismissDragGesture)
                    Spacer(minLength: MiloTheme.margin)
                }
                .padding(edge == .top ? .top : .bottom, padding)
                .allowsHitTesting(isVisible)
            }
        }
        .onAppear {
            if let note = model.note {
                show(note)
            }
        }
        .onDisappear {
            clearTask?.cancel()
            dismissTask?.cancel()
        }
        .onChange(of: model.note) { _, next in
            if let next {
                show(next)
            } else {
                hide()
            }
        }
    }

    private var dismissDragGesture: some Gesture {
        DragGesture(minimumDistance: 4)
            .onChanged { value in
                let delta = value.translation.height
                let towardsEdge = edge == .top ? delta < 0 : delta > 0
                dragOffset = towardsEdge ? delta : delta * 0.18
            }
            .onEnded { value in
                let delta = value.translation.height
                let predicted = value.predictedEndTranslation.height
                let shouldDismiss = edge == .top
                    ? (delta < -28 || predicted < -56)
                    : (delta > 28 || predicted > 56)
                if shouldDismiss {
                    model.dismissNote()
                } else {
                    withAnimation(reduceMotion ? .easeOut(duration: 0.15) : .spring(response: 0.28, dampingFraction: 0.8)) {
                        dragOffset = 0
                    }
                }
            }
    }

    private func show(_ note: AppModel.Note) {
        clearTask?.cancel()
        dismissTask?.cancel()
        let wasHidden = displayedNote == nil || !isVisible
        displayedNote = note
        dragOffset = 0
        if wasHidden {
            isVisible = false
            Task { @MainActor in
                await Task.yield()
                guard !Task.isCancelled, model.note == note else { return }
                withAnimation(reduceMotion ? .easeOut(duration: 0.18) : .spring(response: 0.34, dampingFraction: 0.82)) {
                    isVisible = true
                }
            }
        } else {
            withAnimation(reduceMotion ? .easeOut(duration: 0.18) : .spring(response: 0.34, dampingFraction: 0.82)) {
                isVisible = true
            }
        }
        dismissTask = Task {
            do { try await Task.sleep(for: .seconds(note.failed ? 9 : 5)) }
            catch { return }
            guard !Task.isCancelled, model.note == note else { return }
            model.dismissNote()
        }
    }

    private func hide() {
        dismissTask?.cancel()
        clearTask?.cancel()
        let exitDuration: Double = reduceMotion ? 0.18 : 0.24
        withAnimation(reduceMotion ? .easeOut(duration: exitDuration) : .easeIn(duration: exitDuration)) {
            isVisible = false
        }
        clearTask = Task {
            do { try await Task.sleep(for: .milliseconds(Int((exitDuration * 1000).rounded()) + 30)) }
            catch { return }
            guard !Task.isCancelled, model.note == nil else { return }
            displayedNote = nil
            dragOffset = 0
        }
    }
}
