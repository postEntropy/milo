import SwiftUI

/// The panel a composer control has raised: message attachments, or
/// what a running turn answers to. One at a time, and never in place of the composer.
enum ComposerMenu: Equatable {
    case actions
    case running
}

/// Tracks a disambiguated `@mention` inserted via the composer autocomplete so
/// colliding bot handles and folder names retain the chosen target on send.
struct PickedMention: Equatable, Sendable {
    let kind: MessageMentionRef.Kind
    let id: String
    let token: String
    var start: Int
    var end: Int

    static func adjust(from previous: String, to next: String, current: [PickedMention]) -> [PickedMention] {
        guard !current.isEmpty else { return [] }
        let delta = next.utf16.count - previous.utf16.count
        var kept: [PickedMention] = []
        for item in current {
            if next.utf16Slice(start: item.start, end: item.end) == item.token {
                kept.append(item)
                continue
            }
            let shiftedStart = item.start + delta
            let shiftedEnd = item.end + delta
            if shiftedStart >= 0,
               shiftedEnd <= next.utf16.count,
               next.utf16Slice(start: shiftedStart, end: shiftedEnd) == item.token {
                kept.append(PickedMention(kind: item.kind, id: item.id, token: item.token, start: shiftedStart, end: shiftedEnd))
            }
        }
        return kept
    }

    static func resolve(
        picks: [PickedMention],
        rawDraft: String,
        quotePrefix: String,
        outgoingTrimmed: String
    ) -> [MessageMentionRef] {
        guard !picks.isEmpty else { return [] }
        let rawWithQuote = quotePrefix + rawDraft
        let trimmedStartCount = rawWithQuote.prefix { $0.isWhitespace || $0.isNewline }.utf16.count
        let shift = quotePrefix.utf16.count - trimmedStartCount
        return picks.compactMap { item in
            let start = item.start + shift
            let end = item.end + shift
            guard start >= 0,
                  end <= outgoingTrimmed.utf16.count,
                  outgoingTrimmed.utf16Slice(start: start, end: end) == item.token else {
                return nil
            }
            return MessageMentionRef(kind: item.kind, id: item.id, start: start, end: end)
        }
    }
}

private extension String {
    func utf16Slice(start: Int, end: Int) -> String? {
        guard start >= 0, end >= start, end <= utf16.count,
              let lower = utf16.index(utf16.startIndex, offsetBy: start, limitedBy: utf16.endIndex),
              let upper = utf16.index(utf16.startIndex, offsetBy: end, limitedBy: utf16.endIndex),
              let sLower = String.Index(lower, within: self),
              let sUpper = String.Index(upper, within: self) else {
            return nil
        }
        return String(self[sLower..<sUpper])
    }
}

/// The composer is a filled capsule that floats and stays put: the field grows with what is
/// typed, on one row in an ordinary chat and with the controls under it in a work session —
/// see `work`.
struct Composer: View {
    @Binding var draft: String
    /// Disambiguated `@mention` picks active in the current draft.
    @Binding var pickedMentions: [PickedMention]
    /// The words picked out of an answer, held until the reply is sent.
    @Binding var quote: String?
    /// The files picked and not yet sent, held until the reply is sent with them. They are
    /// picked from the panel this composer's own control raises, and drawn above the field.
    @Binding var drafts: [AttachmentDraft]
    /// The turn an edit forks at, when the draft is an edit rather than a new message.
    @Binding var editing: Int?
    @Binding var focused: Bool
    /// The panel this composer's controls raise, held by the screen: the panel is drawn over
    /// the composer — above the layer that dismisses it — rather than inside it.
    @Binding var menu: ComposerMenu?
    /// Sending, wherever it is asked for. The field's own control and the lines of the panel
    /// the send control raises are one action, so they are one function, on the screen.
    let send: (ClientFrame.Intent) -> Void
    /// Whether this session works in a project, which is what makes the composer two lines:
    /// the work surface keeps the plan switch and the model on the bar, an ordinary chat
    /// keeps the model in the `+` panel.
    let work: Bool
    /// Which composer this is: the one the open session is spoken into, or the one a project's
    /// own page carries, where the words being written are what starts a session.
    ///
    /// The second has no thread behind it yet, so none of the open session's own state belongs
    /// to it — not the queued count, not the job strip, not the control a running turn answers
    /// to. The `+` stays: what it holds is a file on the message **being written**, and that
    /// message is what starts the session — so the first thing said to a project can carry a
    /// file, read the same way the chat reads one.
    enum Role { case session, start }

    var role: Role = .session
    /// The project a session started here will work in, named in the field's own empty state
    /// — the one thing this field does that the chat's does not. Nil on a composer spoken
    /// into a session that already exists: that session's own bar says where it works.
    var project: String? = nil
    /// The planning switch before a session exists. A project's page starts the first
    /// turn, so the choice has to be made there. Nil on a session composer, which reads
    /// the session's own state instead — one control, placed where the session lives.
    var startPlan: Binding<Bool>? = nil
    /// Raising the model picker, from the pill beside the plan switch. The screen owns the
    /// sheet, as it owns the `+` panel — the model is a line of the composer, so choosing
    /// one is the composer's own action.
    let onModel: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Whether the send control is under a finger, for the give every filled control here has.
    /// A control driven by gestures rather than by a `Button` — the long press the panel hangs
    /// on — has to ask for that itself.
    @State private var pressed = false

    var body: some View {
        VStack(spacing: MiloTheme.Space.two) {
            if role == .session, model.queued > 0 {
                HStack(spacing: MiloTheme.Space.two) {
                    Image(systemName: "clock.arrow.circlepath")
                    Text(model.queued == 1 ? "1 message queued" : "\(model.queued) messages queued")
                    Spacer(minLength: 0)
                }
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.muted)
                .padding(.horizontal, MiloTheme.Space.six + MiloTheme.Space.four)
            }

            // The background jobs still running, above the field and below the queued
            // count — the browser's own order. Nothing of the strip is drawn at rest.
            if role == .session, !model.jobs.isEmpty {
                JobStrip(jobs: model.jobs)
            }

            // The plan's own line, said once, with the one action it has. Only in a
            // work session: a plan is about the folder the turn is working in.
            if role == .session, work, model.planMode {
                planBanner
                    .transition(.opacity.combined(with: .offset(y: 6)))
            }

            if let quote {
                quoteStrip(quote)
                    .padding(.horizontal, MiloTheme.margin)
                    .transition(.opacity.combined(with: .offset(y: 6)))
            }

            // What `/` offers, above the field: the browser's own palette, drawn from the
            // daemon's catalog so the two surfaces cannot drift.
            if !palette.isEmpty {
                commandPalette
                    .transition(.opacity.combined(with: .offset(y: 6)))
            } else if !mentionOptions.isEmpty {
                mentionPalette
                    .transition(.opacity.combined(with: .offset(y: 6)))
            }

            // One capsule, two arrangements, and the surface is one in either: what is
            // written, and what it is written with.
            //
            // A work session gives the field a line of its own and drops the controls under
            // it, the chosen model among them — read there without opening anything, which is
            // what the model is on a surface meant for looking at the work. An ordinary chat
            // keeps the controls on the field's own line, with the provider mark beside send
            // to open the model picker. One composer, placed two ways.
            VStack(spacing: MiloTheme.Space.one) {
                if !drafts.isEmpty {
                    DraftStrip(drafts: drafts) { draft in
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.28, bounce: 0.16)) {
                            drafts.removeAll { $0.id == draft.id }
                        }
                    }
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .offset(y: 6)))
                }

                if work {
                    field
                        .padding(.leading, MiloTheme.Space.two + Self.markLead)
                        .padding(.trailing, MiloTheme.Space.two)
                    workRow
                } else {
                    // Centred against the field: the send control is shorter than a line of
                    // text, so bottom-aligning it left the air above it and read as a bump.
                    HStack(alignment: .center, spacing: MiloTheme.Space.one) {
                        actionsButton
                        field
                        modelButton
                        sendControl
                    }
                    .padding(.horizontal, MiloTheme.Space.two)
                }
            }
            // A little air above and below the rows, so the send control does not read as
            // the composer's whole height — the capsule stands taller than what it holds.
            .padding(.vertical, MiloTheme.Space.one)
            .glassEffect(.regular.interactive(), in: RoundedRectangle(cornerRadius: 26))
            .padding(.horizontal, MiloTheme.margin)
            .padding(.bottom, MiloTheme.Space.one)
            .padding(.top, MiloTheme.Space.one)
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: !palette.isEmpty)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: !mentionOptions.isEmpty)
        .animation(reduceMotion ? nil : .spring(duration: 0.28, bounce: 0.14), value: drafts.isEmpty)
        .animation(reduceMotion ? nil : .spring(duration: 0.26, bounce: 0.12), value: quote != nil)
        .animation(reduceMotion ? nil : .spring(duration: 0.26, bounce: 0.12), value: model.planMode)
        .animation(reduceMotion ? nil : .snappy(duration: 0.22), value: role == .session && model.busy)
        .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: canSend)
        .onChange(of: draft) { oldValue, newValue in
            pickedMentions = PickedMention.adjust(from: oldValue, to: newValue, current: pickedMentions)
        }
    }

    /// What the `+`'s own mark takes: the size it is drawn at, inside the wider box the
    /// finger gets. Half of the difference is where that mark's left edge sits, and the
    /// field's text starts on that line — so the two rows of a work composer read as one
    /// column instead of the words hanging off the left of the control below them.
    private static let mark: CGFloat = 17
    private static let markLead: CGFloat = (40 - mark) / 2

    /// What the field says while it is empty.
    ///
    /// A project's own page is where a session is begun, and which folder it will work in is
    /// the one thing that page has not said — the bar names the page, not what writing here
    /// does. The question is gone the moment something is typed, which is why it belongs to
    /// the empty state and not to a line of its own.
    private var prompt: String {
        guard let project, !project.isEmpty else { return "Ask Milo anything" }
        return "Work in \(project)"
    }

    /// The field itself, the same one in either arrangement: the two composers are one
    /// composer placed two ways, so what is typed is typed in one field.
    private var field: some View {
        PasteableComposerField(
            prompt: prompt,
            text: $draft,
            focused: $focused,
            onPasteAttachments: { picked, problems in
                if !picked.isEmpty { drafts.append(contentsOf: picked) }
                if let first = problems.first { model.showNote(first) }
            }
        )
        .padding(.vertical, MiloTheme.Space.two + 2)
        .marksSidewaysDrag()
    }

    /// What `/` offers for what is typed: the names beginning with it, until a space says
    /// the command is chosen — the browser's own rule. The list itself is the daemon's,
    /// sent with the handshake, so the two palettes cannot drift.
    private var palette: [CommandEntry] {
        guard draft.hasPrefix("/"), !draft.contains(" "), !draft.contains("\n") else { return [] }
        let query = draft.dropFirst().lowercased()
        return Array(model.commands.filter { $0.name.hasPrefix(query) }.prefix(8))
    }

    /// A command picked: its name goes into the field with the space that ends the
    /// palette, and the cursor stays where the words go.
    private func choose(_ command: CommandEntry) {
        draft = "/\(command.name) "
        focused = true
    }

    /// The palette's lines, filled like every control here and drawn on the app's own
    /// glass rather than the platform's menu — the same material as the `+` panel.
    private var commandPalette: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
            ForEach(palette) { command in
                Button { choose(command) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: MiloTheme.Space.two) {
                        Text("/\(command.name)")
                            .font(MiloTheme.Text.small.weight(.semibold).monospaced())
                            .foregroundStyle(MiloTheme.foreground)
                        Text(command.hint)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, MiloTheme.Space.three)
                    .frame(minHeight: 44)
                    .background(
                        MiloTheme.surfaceWarm,
                        in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                }
                .buttonStyle(PressableStyle())
                .accessibilityLabel("/\(command.name), \(command.hint)")
            }
        }
        .padding(MiloTheme.Space.two)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
        .padding(.horizontal, MiloTheme.margin)
    }

    private var activeMentionRange: Range<String.Index>? {
        guard let atIndex = draft.lastIndex(of: "@") else { return nil }
        if atIndex > draft.startIndex {
            let before = draft[draft.index(before: atIndex)]
            guard before.isWhitespace || before.isNewline else { return nil }
        }
        let afterAt = draft[draft.index(after: atIndex)...]
        guard !afterAt.contains(where: { $0.isWhitespace || $0.isNewline }) else { return nil }
        return atIndex..<draft.endIndex
    }

    private enum MentionChoice: Identifiable {
        case bot(BotAuthor)
        case project(Project)

        var id: String {
            switch self {
            case .bot(let bot): return "bot:\(bot.id)"
            case .project(let project): return "project:\(project.id)"
            }
        }

        var insertion: String {
            switch self {
            case .bot(let bot): return bot.handle ?? bot.name
            case .project(let project): return project.name
            }
        }
    }

    private var mentionOptions: [MentionChoice] {
        guard let range = activeMentionRange else { return [] }
        let query = draft[draft.index(after: range.lowerBound)...].lowercased()
        let botChoices: [MentionChoice] = model.sessionBot == nil
            ? model.crewBots
                .filter { bot in
                    guard let handle = bot.handle, !handle.isEmpty else { return false }
                    return query.isEmpty || handle.lowercased().contains(query) || bot.name.lowercased().contains(query)
                }
                .prefix(6)
                .map { .bot($0) }
            : []
        let valid = model.projects.filter { $0.error == nil }
        let matched = query.isEmpty
            ? valid
            : valid.filter { $0.name.lowercased().contains(query) || $0.path.lowercased().contains(query) }
        let projectChoices = matched.prefix(max(0, 8 - botChoices.count)).map { MentionChoice.project($0) }
        return botChoices + projectChoices
    }

    private func chooseMention(_ option: MentionChoice) {
        guard let range = activeMentionRange else { return }
        let token = "@\(option.insertion)"
        let inserted = "\(token) "
        let startUtf16 = draft.utf16.distance(from: draft.startIndex, to: range.lowerBound)
        let replaceEndUtf16 = draft.utf16.distance(from: draft.startIndex, to: range.upperBound)
        let delta = inserted.utf16.count - (replaceEndUtf16 - startUtf16)
        let kept = pickedMentions.compactMap { item -> PickedMention? in
            if item.end <= startUtf16 { return item }
            if item.start >= replaceEndUtf16 {
                return PickedMention(
                    kind: item.kind,
                    id: item.id,
                    token: item.token,
                    start: item.start + delta,
                    end: item.end + delta
                )
            }
            return nil
        }
        let picked: PickedMention = switch option {
        case .bot(let bot):
            PickedMention(kind: .bot, id: bot.id, token: token, start: startUtf16, end: startUtf16 + token.utf16.count)
        case .project(let project):
            PickedMention(kind: .folder, id: project.id, token: token, start: startUtf16, end: startUtf16 + token.utf16.count)
        }
        pickedMentions = (kept + [picked]).sorted { $0.start < $1.start }
        draft.replaceSubrange(range, with: inserted)
        focused = true
    }

    private var mentionPalette: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
            ForEach(mentionOptions) { option in
                Button { chooseMention(option) } label: {
                    HStack(alignment: .center, spacing: MiloTheme.Space.three) {
                        switch option {
                        case .bot(let bot):
                            CrewBotAvatar(
                                avatar: CrewAvatarModel.resolved(wire: bot.avatar, id: bot.id, name: bot.name),
                                size: 32
                            )
                            Text("@\(option.insertion)")
                                .font(MiloTheme.Text.small.weight(.semibold).monospaced())
                                .foregroundStyle(MiloTheme.foreground)
                            Text(bot.name)
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                                .lineLimit(1)
                        case .project(let project):
                            Image(systemName: "folder")
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(MiloTheme.muted)
                                .frame(width: 32, height: 32)
                                .background(MiloTheme.surfaceWarm, in: Circle())
                            Text("@\(project.name)")
                                .font(MiloTheme.Text.small.weight(.semibold).monospaced())
                                .foregroundStyle(MiloTheme.foreground)
                            Text(project.path)
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, MiloTheme.Space.three)
                    .frame(minHeight: 44)
                    .background(
                        MiloTheme.surfaceWarm,
                        in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                }
                .buttonStyle(PressableStyle())
            }
        }
        .padding(MiloTheme.Space.two)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
        .padding(.horizontal, MiloTheme.margin)
    }

    private var modelButton: some View {
        Button {
            focused = false
            onModel()
        } label: {
            HStack(spacing: MiloTheme.Space.one) {
                ProviderMark(id: model.providerId, size: 21)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(MiloTheme.muted)
            }
            .foregroundStyle(MiloTheme.foreground)
            .padding(.horizontal, MiloTheme.Space.two)
            .frame(height: 40)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
        .accessibilityLabel("Model")
        .accessibilityValue(model.modelLabel)
    }

    /// The `+`, raising the panel of what belongs to the message.
    ///
    /// It raises the panel rather than opening a menu of the platform's: a platform menu
    /// takes the shape of the control it came from as it opens, and a control inside the
    /// composer then reads as the composer becoming the menu.
    ///
    /// Drawn in either role: what the panel holds is the message being written, not the
    /// session it will be said into.
    private var actionsButton: some View {
        Button {
            focused = false
            menu = menu == .actions ? nil : .actions
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 20, weight: .semibold))
                .foregroundStyle(work ? MiloTheme.foreground2 : MiloTheme.foreground)
                .frame(width: 40, height: 40)
                .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
        .accessibilityLabel("Add to session")
    }

    /// The way to send, or the control a running turn answers to. The same span as the `+`
    /// opposite it, with no padding of its own: two controls on one row line up because they
    /// are the same height, not because each was nudged to look like the other.
    @ViewBuilder private var sendControl: some View {
        if role == .session, model.busy {
            HStack(spacing: MiloTheme.Space.one) {
                if canSend {
                    Button { menu = .running } label: {
                        Image(systemName: "ellipsis")
                            .frame(width: 36, height: 36)
                    }
                    .buttonStyle(PressableStyle())
                    .transition(reduceMotion ? .opacity : .scale(scale: 0.8).combined(with: .opacity))
                    .accessibilityLabel("Turn actions")
                    .accessibilityHint("Choose whether to steer, queue, or stop the turn.")
                }
                busyControl
            }
            .transition(reduceMotion ? .opacity : .scale(scale: 0.85).combined(with: .opacity))
        } else {
            MiloIconButton(
                systemName: "paperplane.fill",
                size: 15,
                span: 32,
                primary: true,
                disabled: !canSend,
                action: { send(.queue) }
            )
            .padding(.trailing, MiloTheme.Space.one)
            .transition(reduceMotion ? .opacity : .scale(scale: 0.85).combined(with: .opacity))
            .accessibilityLabel("Send")
        }
    }

    /// A work session's second line: the files, the shape of the turn with what it runs on,
    /// and the way to send.
    private var workRow: some View {
        HStack(spacing: MiloTheme.Space.one) {
            actionsButton
            turnMenu
            Spacer(minLength: MiloTheme.Space.two)
            sendControl
        }
        .padding(.horizontal, MiloTheme.Space.two)
    }

    /// Whether the plan switch is on: the session's own state, or the choice held for a
    /// session that has not been started yet.
    private var planOn: Bool {
        startPlan?.wrappedValue ?? model.planMode
    }

    private var planChoice: Binding<Bool> {
        Binding(
            get: { planOn },
            set: { on in
                if let startPlan { startPlan.wrappedValue = on } else { model.setPlan(on) }
            }
        )
    }

    /// The shape of the turn and what it runs on, in the platform's own menu: **Build** works
    /// in the folder, **Plan** reads and proposes, and the model opens its picker.
    private var turnMenu: some View {
        Menu {
            Picker("Mode", selection: planChoice) {
                Label("Build", systemImage: "hammer").tag(false)
                Label("Plan", systemImage: "list.bullet.rectangle").tag(true)
            }
            .disabled(startPlan == nil && model.busy)
            Button(action: onModel) {
                Label("Model: \(model.modelLabel)", systemImage: "cpu")
            }
        } label: {
            HStack(spacing: MiloTheme.Space.two) {
                Image(systemName: planOn ? "list.bullet.rectangle" : "hammer")
                    .font(.system(size: 17, weight: .semibold))
                Text(planOn ? "Plan" : "Build")
                    .font(MiloTheme.Text.small)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
            }
            .foregroundStyle(MiloTheme.foreground2)
            .padding(.horizontal, MiloTheme.Space.three)
            .frame(height: 36)
            .background(Capsule().fill(MiloTheme.surfaceWarm))
            .contentShape(Capsule())
        }
        .accessibilityLabel("Turn settings")
        .accessibilityValue("\(planOn ? "Plan" : "Build") mode, \(model.modelLabel)")
        .sensoryFeedback(.selection, trigger: planOn)
    }

    /// The plan's own line above the composer: what the turn is doing, and the one act
    /// that ends it. Filled like every control; the accent is the approve, not the text.
    private var planBanner: some View {
        HStack(spacing: MiloTheme.Space.three) {
            Image(systemName: "list.bullet.rectangle")
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.accent)
            Text("Reading and proposing — Milo is not changing anything.")
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.foreground2)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Approve plan") { model.approvePlan() }
                .font(MiloTheme.Text.small.weight(.semibold))
                .foregroundStyle(MiloTheme.accentOn)
                .padding(.horizontal, MiloTheme.Space.four)
                .padding(.vertical, MiloTheme.Space.two + 1)
                .background(Capsule().fill(MiloTheme.accent))
                .disabled(model.busy || !model.planProposed)
                .opacity(model.busy || !model.planProposed ? 0.5 : 1)
        }
        .padding(.horizontal, MiloTheme.Space.four)
        .padding(.vertical, MiloTheme.Space.three)
        .background(RoundedRectangle(cornerRadius: MiloTheme.Radius.md).fill(MiloTheme.surfaceWarm))
        .padding(.horizontal, MiloTheme.margin)
    }

    /// What is being answered, held at the composer until the reply is sent: the words
    /// picked out, and the way to drop them. The browser keeps the same strip above its own
    /// field, and both take the same shape on the wire — see `quotedLead`.
    ///
    /// It wears the platform's own glass, the material the composer below it is made of:
    /// the faint tint it carried before barely showed against the page, so the strip
    /// vanished instead of standing over the thread it was picked from.
    private func quoteStrip(_ words: String) -> some View {
        HStack(alignment: .top, spacing: MiloTheme.Space.three) {
            Image(systemName: "quote.opening")
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.accent)
            Text(words)
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.foreground2)
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                quote = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(MiloTheme.muted)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Remove quote")
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.vertical, MiloTheme.Space.two)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
    }

    private var canSend: Bool {
        !drafts.isEmpty || !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// While a turn runs the field's own text decides this control. Empty, it stops: a tap
    /// ends the turn, and there is nothing typed that wants sending. With words in it, the
    /// tap sends them as a **steer** — the correction the browser puts on Ctrl/Cmd+Enter,
    /// which on a phone with no keys is the plain tap — and the press held down raises the
    /// panel naming all three things a running turn answers to, so neither queuing nor
    /// stopping nor the steering the tap already does is left for the reader to guess.
    /// Stopping never needs the field cleared first. A deliberate divergence from the
    /// browser, whose tap stays stop and whose plain Enter queues.
    ///
    /// Gestures rather than a button, so the platform tells the tap and the hold apart: a
    /// button answers the finger lifting after a hold as well as the hold itself, and
    /// steering on the way into the panel is not what a long press is asking for.
    @ViewBuilder
    private var busyControl: some View {
        if canSend {
            steerGlyph
                .contentShape(Circle())
                // A lift that came after a hold is the hold's, not a steer: with the panel
                // already up, the tap has nothing to send.
                .onTapGesture { if menu == nil { send(.steer) } }
                .onLongPressGesture(pressing: { pressing in
                    pressed = pressing
                }) {
                    menu = .running
                }
                .scaleEffect(pressed ? 0.97 : 1)
                .opacity(pressed ? 0.85 : 1)
                .animation(reduceMotion ? nil : .snappy(duration: 0.18), value: pressed)
                .transition(reduceMotion ? .opacity : .scale(scale: 0.85).combined(with: .opacity))
                .accessibilityAddTraits(.isButton)
                .accessibilityLabel("Steer")
                .accessibilityHint("Send guidance to the running turn.")
                .accessibilityAction(named: "Queue message") { send(.queue) }
                .accessibilityAction(named: "Stop turn") { model.stop() }
        } else {
            Button(action: model.stop) { stopGlyph }
                .buttonStyle(PressableStyle())
                .transition(reduceMotion ? .opacity : .scale(scale: 0.85).combined(with: .opacity))
                .accessibilityLabel("Stop")
        }
    }

    /// The way to send, wearing what it does: the filled accent the idle send wears, so it
    /// is still read as the way to send, but the turn arrow says the tap steers the running
    /// turn rather than opening a new one — the same mark the panel names that line with.
    private var steerGlyph: some View {
        Image(systemName: "arrow.turn.down.right")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(MiloTheme.accentOn)
            .frame(width: 32, height: 32)
            .background(Circle().fill(MiloTheme.accent))
            .padding(.trailing, MiloTheme.Space.one)
    }

    /// A quiet translucent fill — blends with the composer's glass without cutting an
    /// opaque disc out of it, keeping the accent on the idle send.
    private var stopGlyph: some View {
        Image(systemName: "stop.fill")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(MiloTheme.foreground)
            .frame(width: 32, height: 32)
            .background(Circle().fill(MiloTheme.foreground.opacity(0.14)))
            .contentShape(Circle())
            .padding(.trailing, MiloTheme.Space.one)
    }
}

/// The background jobs still running, in a strip above the composer — the browser's own,
/// drawn from the same `jobs` frame. A job is one glass chip: what it is running, how long
/// it has been going, and the tail of what it has printed, folded until a tap opens it; the
/// control beside the chip stops it. Only running jobs are ever in the list, so an ended one
/// leaves the strip on its own.
struct JobStrip: View {
    let jobs: [JobView]
    @Environment(AppModel.self) private var model
    /// The job whose output is open, by id — one at a time, as the browser keeps it.
    @State private var open: String?

    var body: some View {
        // A clock only while a job is on screen: the elapsed counter has to move, and a
        // timer left running under an empty strip would wake the screen for nothing.
        TimelineView(.periodic(from: .now, by: 1)) { context in
            VStack(spacing: MiloTheme.Space.two) {
                ForEach(jobs) { job in
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        chip(job, now: context.date.timeIntervalSince1970 * 1000)
                        if open == job.id { log(job) }
                    }
                }
            }
        }
        .padding(.horizontal, MiloTheme.margin)
    }

    private func chip(_ job: JobView, now: Double) -> some View {
        HStack(spacing: MiloTheme.Space.two) {
            Button {
                withAnimation(.easeInOut(duration: 0.22)) { open = open == job.id ? nil : job.id }
            } label: {
                HStack(spacing: MiloTheme.Space.two) {
                    Image(systemName: "terminal")
                        .font(.system(size: 15, weight: .regular))
                        .foregroundStyle(MiloTheme.muted)
                    Text(Self.oneLine(job.command))
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.foreground2)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: MiloTheme.Space.two)
                    Text(RelativeTime.elapsed(max(0, now - job.startedAt)))
                        .font(MiloTheme.Text.meta)
                        .foregroundStyle(MiloTheme.muted)
                        .monospacedDigit()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(MiloTheme.muted)
                        .rotationEffect(.degrees(open == job.id ? 90 : 0))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(PressableStyle())
            .accessibilityLabel(open == job.id ? "Hide the job's output" : "Show the job's output")

            // Filled, not outlined: the chip is the surface and this is the one control on
            // it. Pressing it is the confirmation the wire wants.
            Button { model.killJob(job.id) } label: {
                Image(systemName: "stop.fill")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(MiloTheme.foreground)
                    .frame(width: 26, height: 26)
                    .background(Circle().fill(MiloTheme.surface))
            }
            .buttonStyle(PressableStyle())
            .accessibilityLabel("Stop this job")
        }
        .padding(.leading, MiloTheme.Space.four)
        .padding(.trailing, MiloTheme.Space.two)
        .padding(.vertical, MiloTheme.Space.two)
        .glassEffect(.regular, in: Capsule())
    }

    private func log(_ job: JobView) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(job.lines.isEmpty ? "No output yet." : job.lines.joined(separator: "\n"))
                .font(MiloTheme.Text.mono)
                .foregroundStyle(MiloTheme.foreground2)
                .textSelection(.enabled)
                .padding(MiloTheme.Space.three)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))
        .marksSidewaysDrag()
    }

    /// The command on one line: the browser's own `oneLine` clips at eighty characters, so
    /// a long command cannot take the strip's height.
    private static func oneLine(_ command: String) -> String {
        String(command.replacingOccurrences(of: "\n", with: " ").prefix(80))
    }
}

/// The confirmation a tool call needs, waiting where the reply would land.
struct PermissionBar: View {
    let pending: (id: String, request: PermissionRequest, expiresAt: Double)
    @Environment(AppModel.self) private var model

    var body: some View {
        let parts = splitSummary(pending.request.summary)
        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
            HStack(alignment: .center, spacing: MiloTheme.Space.two) {
                Image(systemName: ToolIcons.symbol(pending.request.tool))
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(MiloTheme.accent)
                Text(ToolIcons.approvalTitle(pending.request.tool, summary: pending.request.summary))
                    .font(MiloTheme.Text.base.weight(.semibold))
                    .foregroundStyle(MiloTheme.foreground)
                Spacer(minLength: MiloTheme.Space.two)
                // The daemon lets a prompt expire; the countdown says how long it holds.
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Label(remaining(at: context.date), systemImage: "clock")
                        .font(MiloTheme.Text.small.monospacedDigit())
                        .foregroundStyle(MiloTheme.muted)
                }
            }

            if !parts.body.isEmpty {
                Text(parts.body)
                    .font(MiloTheme.Text.base)
                    .foregroundStyle(MiloTheme.foreground2)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if let unattended = parts.unattended {
                HStack(alignment: .firstTextBaseline, spacing: MiloTheme.Space.two) {
                    Image(systemName: "bolt.shield")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(MiloTheme.mutedStrong)
                    Text("Unattended: \(unattended)")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.mutedStrong)
                }
                .padding(.horizontal, MiloTheme.Space.three)
                .padding(.vertical, MiloTheme.Space.two)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.sm))
            }

            if let scope = pending.request.approvalScope {
                Text(scope)
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
            }

            HStack(spacing: MiloTheme.Space.two) {
                MiloWideButton(title: "Deny") { model.answerPermission(allowed: false) }
                if pending.request.approvalScope != nil {
                    MiloWideButton(title: "Session") { model.answerPermission(allowed: true, remember: true) }
                }
                MiloWideButton(title: "Allow", primary: true) { model.answerPermission(allowed: true) }
            }
        }
        .padding(MiloTheme.Space.four)
        .miloGlassCard(radius: MiloTheme.Radius.lg)
        .padding(.horizontal, MiloTheme.Space.three)
    }

    private func splitSummary(_ raw: String) -> (body: String, unattended: String?) {
        let lines = raw.split(separator: "\n", omittingEmptySubsequences: false)
        if let index = lines.lastIndex(where: { $0.hasPrefix("Unattended: ") }) {
            let unattended = String(lines[index].dropFirst("Unattended: ".count))
            let body = lines.prefix(index).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            return (body, unattended.isEmpty ? nil : unattended)
        }
        return (raw, nil)
    }

    private func remaining(at now: Date) -> String {
        let left = max(0, Int((pending.expiresAt / 1000 - now.timeIntervalSince1970).rounded(.up)))
        return String(format: "%d:%02d", left / 60, left % 60)
    }
}

/// Auto-sizing `UITextView` wrapper that supports pasting images and files from the
/// clipboard alongside ordinary text input.
private struct PasteableComposerField: UIViewRepresentable {
    let prompt: String
    @Binding var text: String
    @Binding var focused: Bool
    let onPasteAttachments: ([AttachmentDraft], [String]) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    func makeUIView(context: Context) -> PasteableTextView {
        let view = PasteableTextView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.font = UIFont.preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(MiloTheme.foreground)
        view.tintColor = UIColor(MiloTheme.accent)
        view.isScrollEnabled = false
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.defaultHigh, for: .vertical)
        view.placeholderText = prompt
        view.onPaste = {
            Task { @MainActor in
                let result = await ClipboardAttachmentReader.read()
                onPasteAttachments(result.drafts, result.problems)
            }
        }
        return view
    }

    func updateUIView(_ uiView: PasteableTextView, context: Context) {
        context.coordinator.parent = self
        if uiView.text != text {
            uiView.text = text
        }
        uiView.placeholderText = prompt
        uiView.updatePlaceholderVisibility()

        if focused, !uiView.isFirstResponder {
            DispatchQueue.main.async {
                if self.focused, !uiView.isFirstResponder {
                    uiView.becomeFirstResponder()
                }
            }
        } else if !focused, uiView.isFirstResponder {
            DispatchQueue.main.async {
                if !self.focused, uiView.isFirstResponder {
                    uiView.resignFirstResponder()
                }
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: PasteableTextView, context: Context) -> CGSize? {
        let width = proposal.width ?? uiView.bounds.width
        guard width > 0 else { return nil }
        let lineHeight = (uiView.font ?? UIFont.preferredFont(forTextStyle: .body)).lineHeight
        let maxHeight = ceil(lineHeight * 8)
        let fitting = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let clampedHeight = max(ceil(lineHeight), min(ceil(fitting.height), maxHeight))
        uiView.isScrollEnabled = fitting.height > maxHeight + 1
        return CGSize(width: width, height: clampedHeight)
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: PasteableComposerField

        init(_ parent: PasteableComposerField) {
            self.parent = parent
        }

        func textViewDidChange(_ textView: UITextView) {
            parent.text = textView.text
            if let pasteable = textView as? PasteableTextView {
                pasteable.updatePlaceholderVisibility()
            }
            textView.invalidateIntrinsicContentSize()
        }

        func textViewDidBeginEditing(_ textView: UITextView) {
            if !parent.focused {
                parent.focused = true
            }
        }

        func textViewDidEndEditing(_ textView: UITextView) {
            if parent.focused {
                parent.focused = false
            }
        }
    }
}

private final class PasteableTextView: UITextView {
    var onPaste: (() -> Void)?
    private let placeholderLabel = UILabel()

    var placeholderText: String = "" {
        didSet {
            placeholderLabel.text = placeholderText
        }
    }

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        placeholderLabel.font = UIFont.preferredFont(forTextStyle: .body)
        placeholderLabel.adjustsFontForContentSizeCategory = true
        placeholderLabel.textColor = UIColor(MiloTheme.muted)
        placeholderLabel.numberOfLines = 1
        placeholderLabel.translatesAutoresizingMaskIntoConstraints = false
        addSubview(placeholderLabel)
        NSLayoutConstraint.activate([
            placeholderLabel.leadingAnchor.constraint(equalTo: leadingAnchor),
            placeholderLabel.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor),
            placeholderLabel.topAnchor.constraint(equalTo: topAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func updatePlaceholderVisibility() {
        placeholderLabel.isHidden = !(text?.isEmpty ?? true)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(UIResponderStandardEditActions.paste(_:)) {
            if ClipboardAttachmentReader.hasAttachableContent || UIPasteboard.general.hasStrings {
                return true
            }
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        if ClipboardAttachmentReader.hasAttachableContent {
            onPaste?()
            return
        }
        super.paste(sender)
    }
}
