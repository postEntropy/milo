import Foundation
import Observation
import SwiftUI
import UIKit

/**
 The one piece of state the whole app reads: where it is (pairing or chat), the
 session on screen, and the list of the others. The transport is a `MiloClient`
 it owns; nothing here knows about URLs beyond the calls it makes.
 */
@MainActor
@Observable
final class AppModel {
    enum Phase {
        case loading
        case pairing
        case chat(Account)
    }

    enum WaitPhase: Equatable, Sendable {
        case waitingResponse
        case thinking
        case writing
        case tool
        case waiting
        case compacting
        case waitingJob
    }

    struct Message: Identifiable, Equatable, Sendable {
        let id = UUID()
        let isUser: Bool
        var parts: [WirePart]
        var attachments: [FrameAttachment]
        /// The files the person picked themselves, still in hand: drawn from their own bytes
        /// while the daemon is given them, and left on the bubble after — what was attached
        /// is what the message is, whether or not the upload landed. A received file, and a
        /// reload of this one, come through `attachments` instead.
        var drafts: [AttachmentDraft] = []
        var streaming: Bool
        /// How long the turn thought, said once when it is over.
        var thought: Double?
        /// Observable phase of an active turn on this message, `nil` once settled.
        var waitPhase: WaitPhase? = nil
        /// True when reasoning occurred without measurable start/end boundaries.
        var hasUnobservedReasoning = false
        /// A line the turn leaves behind — a wait, a rebase, a stop — drawn where the
        /// reply lands.
        var status: String? = nil
        var deliveryId: String? = nil
        /// The turn copied whole, for "Copy raw": the model's words, its thinking and
        /// every tool call with its arguments and result.
        var raw: String? = nil
        /// The same turn with the tool results' own text left out — the path it walked,
        /// every call still named and a failed one still said. Absent when it would read
        /// as `raw`, so the copy control offers it only where it differs.
        var rawNoOutput: String? = nil
        var sources: [TurnSource]? = nil
        /// What the turn cost the model, shown in the message's own menu.
        var tokens: (input: Int, output: Int)? = nil
        /// The button rows a command drew, under its reply.
        var actions: [ActionRow]? = nil
        /// The sessions a `/sessions` reply drew as cards, in place of its words.
        var cards: [SessionCardItem]? = nil
        /// The routine that delivered this message, when one did: the row is drawn as
        /// a card signed with the routine's name and the time it landed, not as an
        /// answer to something the person said.
        var routine: RoutineDelivery? = nil
        var bot: BotAuthor? = nil
        var error: String? = nil

        nonisolated static func == (lhs: Message, rhs: Message) -> Bool {
            lhs.id == rhs.id
                && lhs.isUser == rhs.isUser
                && lhs.streaming == rhs.streaming
                && lhs.waitPhase == rhs.waitPhase
                && lhs.hasUnobservedReasoning == rhs.hasUnobservedReasoning
                && lhs.thought == rhs.thought
                && lhs.status == rhs.status
                && lhs.deliveryId == rhs.deliveryId
                && lhs.raw == rhs.raw
                && lhs.rawNoOutput == rhs.rawNoOutput
                && lhs.sources == rhs.sources
                && lhs.tokens?.input == rhs.tokens?.input
                && lhs.tokens?.output == rhs.tokens?.output
                && lhs.routine == rhs.routine
                && lhs.bot == rhs.bot
                && lhs.error == rhs.error
                && lhs.parts == rhs.parts
                && lhs.attachments == rhs.attachments
                && lhs.drafts == rhs.drafts
                && lhs.actions == rhs.actions
                && lhs.cards == rhs.cards
        }
    }

    private(set) var phase: Phase = .loading
    private(set) var messages: [Message] = []
    private struct PendingDelivery: Codable {
        let id: String
        let session: String
        let text: String
        let files: [String]
        var detail: String
    }
    private var deliveries: [PendingDelivery] = {
        guard let data = UserDefaults.standard.data(forKey: "milo-pending-messages") else { return [] }
        return (try? JSONDecoder().decode([PendingDelivery].self, from: data)) ?? []
    }()
    private var sendTails: [String: Task<Void, Never>] = [:]
    private var sendTailIds: [String: String] = [:]

    private func saveDeliveries() {
        if let data = try? JSONEncoder().encode(deliveries) {
            UserDefaults.standard.set(data, forKey: "milo-pending-messages")
        }
    }

    private func updateDelivery(_ id: String, detail: String?) {
        if let detail {
            if let index = deliveries.firstIndex(where: { $0.id == id }) { deliveries[index].detail = detail }
        } else {
            deliveries.removeAll { $0.id == id }
        }
        saveDeliveries()
        if let index = messages.firstIndex(where: { $0.deliveryId == id }) {
            messages[index].status = detail
            if detail == nil { messages[index].deliveryId = nil }
        }
    }

    func dismissDelivery(_ id: String) {
        deliveries.removeAll { $0.id == id }
        saveDeliveries()
        messages.removeAll { $0.deliveryId == id }
    }

    func deliveryText(_ id: String) -> String? {
        deliveries.first(where: { $0.id == id })?.text
    }

    /// Places the message in the outbox before releasing the composer.
    func queueDraft(_ text: String, intent: ClientFrame.Intent?, drafts: [AttachmentDraft], mentions: [MessageMentionRef] = []) -> Bool {
        guard let account, !sessionId.isEmpty || reopening else {
            note = Note("Wait for the session to finish opening.")
            return false
        }
        let id = UUID().uuidString
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var message = Message(isUser: true, parts: trimmed.isEmpty ? [] : [.text(trimmed)], attachments: [], drafts: drafts, streaming: false)
        message.status = "Sending…"
        message.deliveryId = id
        let destination = reopening ? "chat:\(account.chatId)" : sessionId
        deliveries.append(PendingDelivery(id: id, session: destination, text: trimmed, files: drafts.map(\.name), detail: "Sending…"))
        saveDeliveries()
        messages.append(message)
        let chat = account.chatId
        let previous = sendTails[destination]
        sendTailIds[destination] = id
        sendTails[destination] = Task {
            await previous?.value
            _ = await sendDraft(trimmed, intent: intent, drafts: drafts, mentions: mentions, deliveryId: id, expectedSession: destination.hasPrefix("chat:") ? nil : destination, expectedChat: chat)
            if sendTailIds[destination] == id {
                sendTails.removeValue(forKey: destination)
                sendTailIds.removeValue(forKey: destination)
            }
        }
        return true
    }
    /// Bumped when a thread kept from the session being left is replaced by the one the
    /// handshake brought. The screen cross-fades the two on this, rather than swapping
    /// the old words for the new under the card.
    private(set) var threadHandover = 0
    /// True while switching to another session, from the tap until the new thread arrives or fails.
    private(set) var switchingSession = false
    private(set) var busy = false
    /// Whether this session's turns are proposing rather than working. Kept on the
    /// session, so a screen that reconnects mid-plan opens with the switch already on.
    private(set) var planMode = false
    /// Whether a turn has run under the plan. Approval belongs to the proposal that
    /// turn made, not to whatever the thread said before plan mode went on.
    private(set) var planProposed = false
    /// Messages stacked behind the turn running now, for the composer's queue chip.
    private(set) var queued = 0
    /// The background jobs still running in this session, for the strip above the
    /// composer. The daemon scopes them to the chat, so the strip never draws another
    /// conversation's work.
    private(set) var jobs: [JobView] = []
    /// What `/` offers, sent with the handshake: the same list the browser draws.
    private(set) var commands: [CommandEntry] = []
    /**
     A line the app has to say, where the reply would land, and whether it is a
     failure: a thing that went right is not said in the red a refusal wears. The
     browser draws the same pair — its notice is red only for an error.
     */
    struct Note: Equatable {
        let text: String
        var failed = true

        /// A line to say. A failure unless the caller says otherwise, because that is
        /// what nearly every line here is.
        init(_ text: String, failed: Bool = true) {
            self.text = text
            self.failed = failed
        }
    }
    private(set) var note: Note?
    private(set) var modelName = ""
    private(set) var providerId = ""
    private(set) var sessionId = ""
    private(set) var backendRuntime: String?
    var isBloodBackend: Bool { backendRuntime == "blood" }
    struct SharedPayload: Equatable {
        let id = UUID()
        let text: String
        let attachments: [AttachmentDraft]
    }
    private(set) var pendingShare: SharedPayload?

    func consumePendingShare() -> SharedPayload? {
        defer { pendingShare = nil }
        return pendingShare
    }

    func attachToPrompt(_ draft: AttachmentDraft?) {
        guard let draft else {
            note = Note("That picture could not be attached.", failed: true)
            return
        }
        pendingShare = SharedPayload(text: "", attachments: [draft])
    }

    func handleIncomingURL(_ url: URL) {
        guard url.scheme?.lowercased() == "milo", url.host?.lowercased() == "share" else { return }
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let query = components?.queryItems ?? []
        let text = query.first(where: { $0.name == "text" })?.value ?? ""
        let hasPasteboard = query.first(where: { $0.name == "pasteboard" })?.value == "1"

        var attachments: [AttachmentDraft] = []
        if hasPasteboard {
            for item in UIPasteboard.general.items {
                let nameData = item["dev.milo.attachment.name"] as? Data
                let mimeData = item["dev.milo.attachment.mime"] as? Data
                let name = nameData.flatMap { String(data: $0, encoding: .utf8) } ?? "shared-item"
                let mime = mimeData.flatMap { String(data: $0, encoding: .utf8) } ?? "application/octet-stream"
                if let data = (item["public.png"] as? Data) ?? (item["public.data"] as? Data),
                   data.count <= AttachmentDraft.maxBytes {
                    attachments.append(AttachmentDraft(name: name, mimeType: mime, data: data))
                }
            }
            UIPasteboard.general.items = []
        }

        guard !text.isEmpty || !attachments.isEmpty else { return }
        pendingShare = SharedPayload(text: text, attachments: attachments)
    }

    private(set) var sessionBot: BotAuthor?
    private(set) var crewBots: [BotAuthor] = []
    private(set) var crewTick = 0
    private var turnSawBotStart = false
    private var justSteeredText: String?
    /// Whether the thread is the screen in front — kept by `ChatView`, which knows when a
    /// page is over it or the sessions are up. A reply that lands while this is false is
    /// unread: it arrived after the person left the chat.
    @ObservationIgnored var threadOnScreen = true

    func setThreadOnScreen(_ visible: Bool) {
        let wasVisible = threadOnScreen
        threadOnScreen = visible
        if visible, !wasVisible, !sessionId.isEmpty,
           UIApplication.shared.applicationState == .active {
            Task { await markSeen(sessionId) }
        }
    }

    /// The running model without its vendor prefix, from the catalog's projected
    /// label when loaded or after the last `/` before the picker has been opened.
    var modelLabel: String {
        if let label = models.first(where: { $0.id == modelName })?.label {
            return label
        }
        guard let slash = modelName.lastIndex(of: "/") else { return modelName }
        return String(modelName[modelName.index(after: slash)...])
    }

    /// Friendly display name for the current model, matching the model picker.
    var modelDisplayName: String {
        if modelName.isEmpty { return "—" }
        if let entry = models.first(where: { $0.id == modelName }) {
            return entry.displayTitle
        }
        return modelLabel
    }

    /// Counters, not flags: a haptic fires on an edge, so what it watches is the
    /// moment the answer begins and the moment it lands. `busy` cannot be the
    /// trigger — it goes up on the send — and neither can `turn-start`, which the
    /// daemon sends on acknowledging the send, still the person's own thumb. The
    /// beginning is the turn's first output, whenever that arrives.
    private(set) var answerBegan = 0
    private(set) var answerEnded = 0
    /**
     How many times the daemon said to re-read a folder: a session anywhere in the install
     beginning or ending a turn, or a step in one that may have changed what is on disk. The
     Work screen re-reads a folder's tree, changes and rules on it — the same signal that
     moves the running dot beside a session.
     */
    private(set) var workMoved = 0
    private(set) var connection: MiloClient.State = .idle
    /// Incremented each time the socket reaches `.online`, so screens that failed or
    /// missed data while offline can reload as soon as the daemon is reachable again.
    private(set) var onlineEpoch = 0
    /**
     Whether the socket is worth a line yet. Held back for a moment: leaving the app
     drops the socket and coming back dials again in a second or two, and a line that
     appears and clears inside that is a flicker about a wait that was over before it
     could be read. The hold starts when the socket goes down and not at each state on
     the way back — passing through `offline` and `connecting` is one wait, not two. A
     refusal is not a wait: the daemon answered, so it is said at once, the way it
     always was.
     */
    private var connectionSaid = false
    /**
     What the chat draws about the socket, or nothing when there is nothing worth
     saying. Read off the state rather than copied out of it when the line is earned, so
     the words always name the socket as it is now — a wait moving from `offline` to
     `connecting` says the one it is in, not the one the hold began on. An outage is
     what waits; a state the daemon itself gave — a refusal, a frame this app cannot
     read — is an answer, and answers are not held back.
     */
    var connectionLine: String? {
        switch connection {
        case .online, .idle:
            return nil
        case .refused(let reason):
            return reason
        case .unreadable:
            return connection.wording
        case .connecting, .offline:
            return connectionSaid ? "\(connection.wording) Milo may still be working on the server." : nil
        }
    }
    private(set) var pending: (id: String, request: PermissionRequest, expiresAt: Double)?

    // The drawer.
    private(set) var sessions: [SessionSummary] = []

    // The routines, and the reminders the phone schedules from them.
    private(set) var routines: [RoutineSummary] = []
    private(set) var routinesLoading = false
    /// Why the routines could not be read, or why an action on one was refused — the
    /// Routines screen draws this where the note would land.
    private(set) var routinesError: String?
    /// A routine a tapped reminder asked to open; the Routines screen reads it, then
    /// clears it.
    var pendingRoutine: String?

    // The task lists shared across sessions.
    private(set) var taskLists: [TaskList] = []
    private(set) var taskListsLoading = false
    private(set) var taskListsSaving = false
    /// Why the task lists could not be read, or why an action on one was refused.
    private(set) var taskListsError: String?

    /// The project the open session works in, as the handshake resolved it — nil on an
    /// ordinary chat, which is what tells the two composers apart.
    private(set) var sessionProject: Project?

    // The folders a session can work in, and the sessions that ran in one.
    private(set) var projects: [Project] = []
    private var sessionsSeq = 0
    private(set) var projectsLoading = false
    private(set) var projectsSaving = false
    /// Bumped per read and per action, so a read already on its way — asked before a write
    /// landed — cannot overwrite the list the write answered with.
    private var projectsSeq = 0
    /// How many reads are in the air, so the spinner lasts until the last of them answers.
    private var projectsReads = 0
    /// Why the projects could not be read, or why an action on one was refused — the
    /// Work screen draws this; a change that went through is drawn by the list itself.
    private(set) var projectsError: String?
    /// Whether a read of the projects has answered at least once. Before that, a session
    /// naming a project is treated as work rather than shown under the chats: the id may
    /// still be one of them, and the wrong roof is worse than a beat of nothing.
    private(set) var projectsRead = false
    /// The session each world was last in, so the drawer's switch goes back to it: a work
    /// session cannot become a chat, so leaving one is going back to the chat last read.
    /// A session a tapped reply notice asked to open; the chat reads it, then clears it.
    var pendingSession: String?
    /// Whether the session now opening came from such a tap. Taken back by the chat once it
    /// has landed there, so a session opened any other way still starts where it always did.
    var openedFromNotice = false
    private let notifications = PhoneNotifications.shared
    /// The system's own hold on a running turn, which is the longer one — see the type.
    private let continuedTurn = ContinuedTurn.shared

    /// The ideas the model drew from what Milo knows, for the welcome screen. Empty
    /// until the daemon draws them; the standing four stand in meanwhile.
    private(set) var ideas: [Idea] = []

    /// Dynamic quick-reply or follow-up suggestions for the last finished assistant turn.
    private(set) var followUps: [String] = []

    /// The cards the welcome screen draws, from what is actually here — the browser's
    /// own builder, over the session list and the ideas.
    var suggestions: [Suggestion] {
        buildSuggestions(
            sessions: sessions,
            ideas: ideas,
            currentId: sessionId
        )
    }

    // The panel beside the chat.
    /**
     What the daemon says is on the panel: its tabs, in the order they opened, and the one
     in front. Held here rather than in the view, so the frame that opens a tab and the
     screen that draws it cannot disagree about what is up — and so switching sessions
     drops it in the one place every switch goes through.
     */
    private(set) var panel: PanelView?
    /**
     Whether the panel is showing. The phone's own preference, kept the way the appearance
     and the folded tools are, and the reason is the browser's: a panel the model revealed
     is not the person's own choice about what their screen looks like. What the handshake
     brings back is the tabs; whether they are covered comes from here.
     */
    var panelOpen = UserDefaults.standard.object(forKey: AppModel.panelOpenKey) as? Bool ?? false {
        didSet { UserDefaults.standard.set(panelOpen, forKey: Self.panelOpenKey) }
    }
    private static let panelOpenKey = "panel-open"

    // The model picker.
    private(set) var providers: [ProviderInfo] = []
    private(set) var models: [ModelInfo] = []
    private(set) var modelsLoading = false
    /**
     Why a catalog came back empty, when it did not simply come back empty: the picker
     draws this instead of the line about no models, so a refusal is never reported as
     a catalog with nothing in it. The browser keeps the same distinction.
     */
    private(set) var modelsError: String?

    var pairingHost = ""
    var pairingCode = ""
    var pairingError: String?
    var pairing = false

    private let client = MiloClient()
    /// Whether the turn in flight has announced its first output yet, so the beginning
    /// is said once however many pieces arrive.
    private var began = false
    /// How long a wait lasts before it earns the line, and the hold itself while it
    /// is running — one hold for the whole outage.
    private static let lineDelay: Duration = .seconds(2)
    private var lineWork: Task<Void, Never>?
    /// The words a fork or an early send on a fresh session owes: sent once the socket is
    /// speaking to the new session, together with the names of whatever files it carried —
    /// the bytes are already with the daemon, so the ids are what is left to hand over.
    private var owed: String?
    private var owedSessionId: String?
    private var owedIntent: ClientFrame.Intent?
    private var owedUploads: [String] = []
    private var owedMentions: [MessageMentionRef] = []

    private func clearOwed() {
        owed = nil
        owedSessionId = nil
        owedIntent = nil
        owedUploads = []
        owedMentions = []
    }
    private var reopening = false
    private var creatingSession = false
    private var sessionTransitionEpoch = 0
    private var preservedNoteOnNextReady: Note?
    private var started = false
    /// Whether the thread on screen is the one being left, kept until the socket hands
    /// over the session being opened. It tells the handshake's own "the person already
    /// spoke in this fresh session" rule that these words are not that session's.
    private var threadKept = false

    private var account: Account? {
        if case .chat(let account) = phase { return account }
        return nil
    }

    var accountDisplay: String {
        account?.display ?? ""
    }

    func fetchToolPreview(id: String, callId: String) async -> ToolPreviewResult {
        guard let account, !callId.isEmpty, !sessionId.isEmpty else { return .unavailable }
        return await MiloApi.fetchToolPreview(account, id: id, callId: callId, sessionId: sessionId)
    }

    func reconnect() {
        guard let account else { return }
        client.disconnect()
        client.connect(to: account)
    }

    init() {
        client.onState = { [weak self] state in self?.moved(to: state) }
        client.onFrame = { [weak self] frame in self?.received(frame) }
        client.onSendFailed = { [weak self] in self?.unsent() }
        // A tapped notice names something to open: the routine a reminder was about, or the
        // session a reply's answer is in. A tap that came to launch the app can arrive
        // before this model is listening — the notice keeps it, and it is claimed here.
        notifications.onTap = { [weak self] tapped in self?.opened(tapped) }
        if let waited = notifications.takePendingTap() { opened(waited) }
    }

    /// A tapped notice names what to open; this is the one place that reading is made.
    private func opened(_ tapped: PhoneNotifications.Tapped) {
        switch tapped {
        case .routine(let id): pendingRoutine = id
        case .session(let id): pendingSession = id
        }
    }

    func load() async {
        if let account = AccountStore.load() {
            phase = .chat(account)
            // The list the daemon last answered with, so a launch while it is down still
            // names the sessions that were there. The refresh below replaces it.
            restoreSessions()
        } else {
            phase = .pairing
        }
    }

    /**
     The socket moved. `connection` is the truth of it and is current from the moment
     it happens — the settings screen reads it as it is; the line the chat draws is
     what waits, and only for a wait.
     */
    private func moved(to state: MiloClient.State) {
        connection = state
        switch state {
        case .online:
            clearHold()
            onlineEpoch += 1
            Task { await refreshSessions() }
            Task { await refreshTaskLists() }
            Task { await refreshProjects() }
            Task { await refreshRoutines() }
            Task { await refreshUpdateSummary() }
        case .idle:
            clearHold()
        case .refused, .unreadable:
            // The daemon spoke, so this is an answer rather than an outage: it is said at
            // once, and `connectionLine` reads its words — a reason it gave, or this app's
            // own account of a frame it could not make out — straight off the state.
            clearHold()
            if reopening {
                reopening = false
                switchingSession = false
                if owed != nil {
                    clearOwed()
                    busy = false
                    unsent()
                }
            }
        case .connecting, .offline:
            // Already holding: this is the same outage passing through another state,
            // and the line reads whatever the socket is doing when the hold expires.
            guard lineWork == nil else { return }
            lineWork = Task { [weak self] in
                try? await Task.sleep(for: Self.lineDelay)
                guard !Task.isCancelled, let self else { return }
                self.lineWork = nil
                self.connectionSaid = true
            }
        }
    }

    private func clearHold() {
        lineWork?.cancel()
        lineWork = nil
        connectionSaid = false
    }

    static func isConnectionError(_ error: Error) -> Bool {
        if error is URLError { return true }
        if case ApiError.unreachable = error { return true }
        return false
    }

    /// Consumes a transport reachability error when the socket is already down or
    /// reconnecting, surfacing `ConnectionPill` immediately instead of drawing a second
    /// disconnection alert on the active screen.
    func consumeConnectionError(_ error: Error) -> Bool {
        guard Self.isConnectionError(error), connection != .online else { return false }
        connectionSaid = true
        return true
    }

    /// What a call that came back wrong has to say. One place, so every failure reads
    /// the same way — the daemon's own words when it gave a reason, the system's
    /// otherwise.
    private func failed(_ error: Error) {
        note = Note((error as? LocalizedError)?.errorDescription ?? error.localizedDescription)
    }

    /// Runs the initial session bind once when the authenticated shell opens so switching
    /// tabs never restarts the open session.
    func start(at account: Account) async {
        guard !started else { return }
        started = true
        let opened = await openPendingSession()
        if !opened {
            await openInitialFreshSession(at: account)
        }
        await refreshSessions()
    }

    private func openInitialFreshSession(at account: Account) async {
        sessionTransitionEpoch += 1
        let epoch = sessionTransitionEpoch
        preservedNoteOnNextReady = nil
        reopening = true
        var next = account
        next.chatId = AccountStore.freshChatId()
        do {
            try await MiloApi.newSession(next)
            guard epoch == sessionTransitionEpoch else { return }
            AccountStore.save(next)
            phase = .chat(next)
        } catch {
            guard epoch == sessionTransitionEpoch else { return }
            if case ApiError.unreachable = error { connectionSaid = true }
            else { failed(error) }
            // The socket is opened either way: a daemon that could not start a session
            // leaves the conversation it does know for the socket to replay.
            next = account
        }
        client.connect(to: next)
    }

    // MARK: - Pairing

    func pair() async {
        guard !pairing else { return }
        guard let address = parseAddress(pairingHost) else {
            pairingError = "That is not an address. Try 192.168.1.20 or name:7717."
            return
        }
        let code = pairingCode.trimmingCharacters(in: .whitespaces)
        guard code.count >= 6 else {
            pairingError = "The code is six digits — run `milo pair` for one."
            return
        }
        pairing = true
        pairingError = nil
        defer { pairing = false }
        do {
            let device = try await Pairing.claim(
                host: address.host,
                port: address.port,
                code: code,
                deviceName: UIDevice.current.name
            )
            guard device.protocolVersion == miloProtocolVersion else {
                pairingError = "This app speaks protocol \(miloProtocolVersion) and the daemon speaks \(device.protocolVersion)."
                return
            }
            let account = Account(
                host: address.host,
                port: address.port,
                token: device.token,
                chatId: AccountStore.chatId
            )
            // Pairing a code proves only the HTTP route that mints the token. The socket
            // the chat runs on is a second upgrade and can fail where the claim went
            // through, so it is opened here: a pair that cannot connect is barred on this
            // screen, with the reason, rather than left as a chat that never comes up.
            switch await Pairing.probe(account) {
            case .online:
                AccountStore.save(account)
                pairingHost = ""
                pairingCode = ""
                phase = .chat(account)
            case .refused(let reason):
                pairingError = reason
            case .noSocket:
                pairingError = "Reached \(account.display) and got a token, but the socket at /ws never opened. A tunnel or proxy in front must forward WebSocket Upgrade, and `milo serve` must be running."
            }
        } catch {
            pairingError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    /// Pairs from a scanned link: the address and the code arrive together.
    func pair(scanned text: String) async {
        guard let link = PairingLink(text: text) else {
            pairingError = "That is not a Milo pairing code. Scan the QR `milo pair` printed."
            return
        }
        pairingHost = "\(link.host):\(link.port)"
        pairingCode = link.code
        await pair()
    }

    func unpair() {
        client.disconnect()
        AccountStore.clear()
        started = false
        clearPendingFrames()
        messages = []
        threadKept = false
        sessions = []
        UserDefaults.standard.removeObject(forKey: Self.sessionsCacheKey)
        ideas = []
        jobs = []
        routines = []
        taskLists = []
        taskListsError = nil
        projects = []
        projectsError = nil
        projectsRead = false
        panel = nil
        pending = nil
        note = nil
        settingsRequest += 1
        settingsLoadedForDaemon = nil
        settingsLoading = false
        settingsError = nil
        auth = nil
        presets = []
        providerEntries = [:]
        chatGpt = nil
        providerAccounts = [:]
        chatGptLogin = nil
        chatGptPoll?.cancel()
        chatGptPoll = nil
        gateways = [:]
        memoryRecallLimit = nil
        memoryDerive = true
        memoryEmbedding = nil
        memoryStats = nil
        memoryNotesRequest += 1
        memoryNotes = nil
        memoryNotesMore = false
        installedSkills = []
        popularSkillsRequest += 1
        popularSkillsLoadedForDaemon = nil
        popularSkills = []
        popularSkillsLoading = false
        skillChoices = nil
        mcpReport = nil
        googleReport = nil
        detectedBrowsers = nil
        detectedProfiles = nil
        setupJob = nil
        models = []
        providers = []
        modelsError = nil
        modelName = ""
        providerId = ""
        sessionTransitionEpoch += 1
        preservedNoteOnNextReady = nil
        phase = .pairing
        // Nothing is running for this phone any more, so the system's hold on the turn goes
        // with the install rather than keeping the phone awake for a daemon it has left.
        continuedTurn.end()
        // The reminders belonged to the install just left; an empty sync takes them off
        // the system without touching anything else the app may hold.
        Task { await notifications.sync([]) }
    }

    // MARK: - The turn

    /// Sends as its own turn, or — with `intent` — steers the turn already running.
    ///
    /// A file the person attached goes to the daemon first, and the name it answers with is
    /// what the turn carries: the bytes ride over HTTP and only the id goes over the socket,
    /// the same two-step the browser makes. The bubble is drawn with the file at once, so
    /// the picture is the feedback while the upload is in flight rather than a wait with
    /// nothing on it. A file the daemon never got stays on the bubble and the note says so —
    /// what was attached is what the message is, even when it did not land.
    func send(_ text: String, intent: ClientFrame.Intent? = nil, drafts: [AttachmentDraft] = [], mentions: [MessageMentionRef] = []) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !drafts.isEmpty else { return }
        // The chat exists only inside a bound install, so this is the account the upload
        // goes to rather than a second source for one.
        guard let account else { return }
        followUps = []
        // Words typed into the session being opened are the first thing said there: the
        // thread kept from the one being left goes at once, and the empty id makes this
        // bubble the thing the handshake leaves alone — the fresh-session path exactly.
        if threadKept {
            messages = []
            sessionId = ""
            threadKept = false
        }
        messages.append(
            Message(
                isUser: true,
                parts: trimmed.isEmpty ? [] : [.text(trimmed)],
                attachments: [],
                drafts: drafts,
                streaming: false
            )
        )
        guard !drafts.isEmpty else {
            deliver(trimmed, intent: intent, uploadIds: [], mentions: mentions)
            return
        }
        busy = true
        askToStayOn()
        Task {
            do {
                var ids: [String] = []
                for draft in drafts {
                    ids.append(
                        try await MiloApi.upload(draft.data, name: draft.name, mimeType: draft.mimeType, account: account)
                    )
                }
                deliver(trimmed, intent: intent, uploadIds: ids, mentions: mentions)
            } catch {
                busy = false
                failed(error)
            }
        }
    }

    /// Keeps the composer's words and files in hand until the daemon accepts them.
    func sendDraft(_ text: String, intent: ClientFrame.Intent?, drafts: [AttachmentDraft], mentions: [MessageMentionRef] = [], deliveryId: String? = nil, expectedSession: String? = nil, expectedChat: String? = nil) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !drafts.isEmpty, let account else {
            if let deliveryId { updateDelivery(deliveryId, detail: "Milo is disconnected.") }
            return false
        }
        if (expectedSession != nil && expectedSession != sessionId) || (expectedChat != nil && expectedChat != account.chatId) {
            if let deliveryId { updateDelivery(deliveryId, detail: "The session changed before the message could be sent.") }
            return false
        }
        // A project's first message is written while its new session connects.
        // Hold it at the composer until that particular chat has finished binding.
        for _ in 0..<150 where reopening {
            try? await Task.sleep(nanoseconds: 100_000_000)
            if self.account?.chatId != account.chatId {
                if let deliveryId { updateDelivery(deliveryId, detail: "The session changed before the message could be sent.") }
                note = Note("The session changed before the message could be sent.")
                return false
            }
        }
        guard !reopening else {
            if let deliveryId { updateDelivery(deliveryId, detail: "The session did not finish opening. Try again.") }
            note = Note("The session did not finish opening. Try again.")
            return false
        }
        let destination = sessionId
        do {
            var ids: [String] = []
            for draft in drafts {
                ids.append(try await MiloApi.upload(draft.data, name: draft.name, mimeType: draft.mimeType, account: account))
            }
            guard sessionId == destination else {
                if let deliveryId { updateDelivery(deliveryId, detail: "The session changed while the files were uploading.") }
                note = Note("The session changed while the files were uploading.")
                return false
            }
            let frame: ClientFrame = trimmed.hasPrefix("/") && ids.isEmpty
                ? .command(text: trimmed) : .send(text: trimmed, intent: intent, uploadIds: ids, mentions: mentions)
            let message = Message(isUser: true, parts: trimmed.isEmpty ? [] : [.text(trimmed)], attachments: [], drafts: drafts, streaming: false)
            if deliveryId == nil { messages.append(message) }
            let outcome = await client.sendConfirmed(frame, requestId: deliveryId ?? UUID().uuidString)
            if let error = outcome.error {
                if let deliveryId { updateDelivery(deliveryId, detail: error) }
                else { messages.removeAll { $0.id == message.id } }
                note = Note(error)
                return false
            }
            if let deliveryId, deliveries.contains(where: { $0.id == deliveryId }) {
                updateDelivery(deliveryId, detail: (trimmed.hasPrefix("/") && ids.isEmpty) || outcome.steered ? nil : "Queued")
            }
            askToStayOn()
            return true
        } catch {
            if let deliveryId { updateDelivery(deliveryId, detail: error.localizedDescription) }
            failed(error)
            return false
        }
    }

    /**
     Hands the message to the socket once whatever it carried has a name. Held while a fresh
     session is still completing its bind or socket handshake, so the bubble stays in place
     and the words leave as soon as the socket opens.
     */
    private func deliver(_ text: String, intent: ClientFrame.Intent?, uploadIds: [String], mentions: [MessageMentionRef] = []) {
        if reopening {
            owed = text
            owedIntent = intent
            owedUploads = uploadIds
            owedMentions = mentions
            if !text.hasPrefix("/") || !uploadIds.isEmpty {
                busy = true
                askToStayOn()
            }
            return
        }
        // A slash command goes as its own frame, never as a turn the model answers: the
        // daemon runs it out of band and replies with a `command-result`. Sent as a turn
        // it would be handled inside the turn body and leave an empty row beside the
        // answer. No `busy` either — a command finishes at once, the daemon's own `state`
        // frame says whether anything is running. The browser's own rule. A message with a
        // file is never a command: a file has no way into one, so it goes as the turn it was
        // typed into — the same rule the browser keeps.
        if text.hasPrefix("/") && uploadIds.isEmpty {
            if !client.send(.command(text: text)) { unsent() }
            return
        }
        busy = true
        askToStayOn()
        if !client.send(.send(text: text, intent: intent, uploadIds: uploadIds, mentions: mentions)) { unsent() }
    }

    /// Sends a turn whose destination is pinned on it — how the Routines screen makes
    /// one for a chat that is not this one. Same path as any send, so the answer lands
    /// in the thread like everything else.
    @discardableResult
    func send(_ text: String, target: SendTarget) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        messages.append(Message(isUser: true, parts: [.text(trimmed)], attachments: [], streaming: false))
        busy = true
        askToStayOn()
        if !client.send(.send(text: trimmed, target: target)) {
            unsent()
            return false
        }
        return true
    }

    /**
     Asks the system to keep the phone on this turn once the screen goes, which is what the
     reply notice needs to have anything to say. Asked on the send and only there: the
     system takes a continued task from the foreground, and only for a person's own action
     — a send is exactly that.
     */
    private func askToStayOn() {
        guard notifications.replyNoticeOn else { return }
        continuedTurn.begin()
    }

    /// Stops a background job. Pressing the control is the confirmation; the daemon
    /// answers only when there was nothing left to stop, and the redrawn strip is what
    /// takes the job away.
    func killJob(_ id: String) {
        client.send(.jobKill(id: id))
    }

    /**
     A press on a `command-result` control. The cards open the session they name — the
     web's own `resume:` convention, handled here rather than on the wire — and a button
     travels as an `action` carrying the message it belongs to, so the daemon's answer
     takes that bubble's place.
     */
    func act(_ actionId: String, messageId: String?) {
        if actionId.hasPrefix("resume:") {
            Task { await resume(String(actionId.dropFirst("resume:".count))) }
            return
        }
        client.send(.action(actionId: actionId, messageId: messageId))
    }

    /// Said the same way wherever a message fails to leave, so the two paths cannot
    /// describe one failure differently.
    private func unsent() {
        note = Note("That did not reach the daemon. Check the connection and try again.")
    }

    /// Where a delivered file is fetched, for the image loader: the daemon serves only
    /// the id it registered, and the token rides in the query because a loader sends no
    /// header — the very request the browser builds for its own `<img>`.
    func attachmentURL(_ id: String) -> URL? {
        guard let account,
              let encodedId = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let encodedToken = account.token.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)
        else { return nil }
        return account.url("/attachment/\(encodedId)?t=\(encodedToken)")
    }

    // MARK: - The panel

    /// Where a panel artifact's bytes are fetched: the same inline request the browser makes,
    /// with the token in the query — a `WKWebView`, a `PDFView` and an image loader all send
    /// no header of ours.
    func panelURL(_ id: String) -> URL? {
        guard let account,
              let encodedId = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              let encodedToken = account.token.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)
        else { return nil }
        return account.url("/panel/\(encodedId)?t=\(encodedToken)")
    }

    /// The live browser's own stream: one request that never ends, the daemon writing a JPEG
    /// per frame and stopping when the last watcher lets go of it.
    func browserFramesURL(profile: String?) -> URL? {
        guard let account,
              let encodedToken = account.token.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)
        else { return nil }
        return account.url("/browser/frames?t=\(encodedToken)" + (profile.map { "&profile=\($0)" } ?? ""))
    }

    /// How much of a document is read before it stops. The browser's own ceiling, so a file
    /// far too big to read is cut off in the same place on both surfaces rather than each
    /// choosing a size of its own.
    private static let documentCap = 512 * 1024

    /// A document's words, for the tab that draws them. Over HTTP rather than the wire: the
    /// bytes never ride the socket, and the file is read as it is now — which is what lets
    /// an edit on the machine show the next time the tab is drawn, without reopening it.
    func panelText(_ id: String) async throws -> (text: String, truncated: Bool) {
        let data = try await panelData(id)
        let truncated = data.count > Self.documentCap
        return (String(decoding: data.prefix(Self.documentCap), as: UTF8.self), truncated)
    }

    /// A panel artifact's bytes. One request for every kind that is fetched rather than
    /// streamed, so the address, the token and what a refusal says cannot drift apart.
    func panelData(_ id: String) async throws -> Data {
        guard let url = panelURL(id) else { throw ApiError.badAddress }
        let (data, response) = try await URLSession.shared.data(from: url)
        guard (response as? HTTPURLResponse).map({ (200..<300).contains($0.statusCode) }) ?? false else {
            throw ApiError.refused("That file could not be read from the daemon.")
        }
        return data
    }

    /// Brings a panel tab to the front. It travels to the daemon, which redraws the panel and
    /// sends it back: two screens watching one chat cannot then disagree about which tab is in
    /// front — the browser's own round trip.
    func activatePanelTab(_ key: String) {
        client.send(.panelActivate(key: key))
    }

    /// Closes a tab by key. Closing the last one takes the panel down, which is the daemon's
    /// answer to draw rather than a guess made here.
    func closePanelTab(_ key: String) {
        client.send(.panelClose(key: key))
    }

    /// A pointer or a key the person sent into the live browser. Their own act, so nothing is
    /// confirmed; where it failed, the daemon says.
    func sendPanelInput(_ input: PanelInput, profile: String?) {
        if !client.send(.panelInput(input, profile)) { unsent() }
    }

    enum SettingsRoute: Hashable {
        case providers
    }

    var requestedSettingsRoute: SettingsRoute?

    func openProvidersSettings() {
        requestedSettingsRoute = .providers
    }

    func stop() {
        if owed != nil {
            clearOwed()
            busy = false
            return
        }
        client.send(.control(.stop))
    }

    /// Turns the session into a planning turn, or back. The daemon owns the state: the
    /// `plan` frame is what moves the switch, so a sibling screen agrees with this one.
    func setPlan(_ on: Bool) {
        // A switch moved now says nothing about the turn that already ran; the next
        // turn under the plan is what earns approval.
        planProposed = false
        if !client.send(.setPlan(on)) { unsent() }
    }

    /// Approves the plan. The daemon leaves plan mode and starts the execution turn, so
    /// there is no second message for the person to write.
    func approvePlan() {
        if !client.send(.approvePlan) { unsent() }
    }

    func answerPermission(allowed: Bool, remember: Bool = false) {
        guard let pending else { return }
        self.pending = nil
        client.send(.control(remember ? .always : (allowed ? .allow : .deny), id: pending.id))
    }

    // MARK: - Sessions

    /// The drawer as the daemon last described it, kept on the phone so a launch while
    /// the daemon is down still names the sessions that were there. The address it came
    /// from is part of what is kept: a list written by one install is never drawn as
    /// another's, and unpairing takes it away with the install it described.
    private struct SessionsCache: Codable {
        let daemon: String
        let sessions: [SessionSummary]
    }

    private static let sessionsCacheKey = "sessions-cache"

    func refreshSessions() async {
        guard let account else { return }
        sessionsSeq += 1
        let mine = sessionsSeq
        do {
            let next = try await MiloApi.sessions(account).sorted { $0.updatedAt > $1.updatedAt }
            guard mine == sessionsSeq else { return }
            // The thread on screen is being read: a list that still calls it unread is
            // behind that look, so the mark is not drawn on the session the person is in.
            let shown = threadOnScreen ? next.map { $0.id == sessionId ? $0.looked : $0 } : next
            // The drawer is re-read whenever it opens, and a read that says exactly
            // what is already there has nothing to tell the screens: publishing it
            // again would rebuild the list under whatever is happening on screen.
            // Only a list that moved is handed over.
            if shown != sessions {
                sessions = shown
                cacheSessions(account)
            }
        } catch {
            if mine == sessionsSeq {
                if case ApiError.unreachable = error { connectionSaid = true }
                else { failed(error) }
            }
        }
    }

    /// The session is in front of the person: the daemon records the look, and the row
    /// loses its mark here in the same move — the watermark is the install's, so the
    /// browser is cleared with it. A mark that could not be written stays where it was:
    /// reading it as seen would claim a look the daemon never recorded, and the next
    /// read of the list tells the truth.
    private func markSeen(_ id: String) async {
        guard let account, !id.isEmpty else { return }
        do {
            try await MiloApi.markSessionSeen(account, id: id)
        } catch {
            return
        }
        sessions = sessions.map { $0.id == id ? $0.looked : $0 }
        cacheSessions(account)
    }

    /// Writes down the list just read, so the next launch has it before the daemon
    /// answers — or when it cannot.
    private func cacheSessions(_ account: Account) {
        guard let data = try? JSONEncoder().encode(SessionsCache(daemon: account.display, sessions: sessions)) else {
            return
        }
        UserDefaults.standard.set(data, forKey: Self.sessionsCacheKey)
    }

    /// Brings back the list the daemon last answered with, when it was this install's.
    /// The running mark is dropped on the way in: it described a turn that may be over,
    /// and a row read from disk has no way to know.
    private func restoreSessions() {
        guard let account,
              let data = UserDefaults.standard.data(forKey: Self.sessionsCacheKey),
              let cached = try? JSONDecoder().decode(SessionsCache.self, from: data),
              cached.daemon == account.display else { return }
        sessions = cached.sessions.map(\.settled).sorted { $0.updatedAt > $1.updatedAt }
    }

    func newSession() async {
        _ = await startFreshSession(prompt: nil)
    }

    @discardableResult
    func startSessionWithPrompt(_ prompt: String) async -> Bool {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return await startFreshSession(prompt: trimmed)
    }

    private func startFreshSession(prompt: String?) async -> Bool {
        guard let account, !creatingSession else { return false }
        creatingSession = true
        defer { creatingSession = false }
        // Clear the screen in the same frame the person pressed New session, so the old
        // thread does not linger while the drawer closes and the keyboard rises.
        reopening = true
        switchingSession = false
        clearOwed()
        owed = prompt
        resetSessionState()
        let outcome = await openFreshOutcome(account, bind: {
            try await MiloApi.newSession($0)
        }, afterBind: { id in
            if prompt != nil { owedSessionId = id }
        })
        switch outcome {
        case .opened:
            return true
        case .failed:
            reopening = false
            clearOwed()
            preservedNoteOnNextReady = note
            client.connect(to: account)
            return false
        case .superseded:
            return false
        }
    }

    @discardableResult
    func resume(_ id: String) async -> Bool {
        // The selected row can still be tapped while its drawer is open. If it is already
        // this session, dismiss the drawer without rebinding the socket or replaying the
        // whole transcript under the person's finger.
        if id == sessionId { return true }
        guard let account else { return false }
        reopening = true
        switchingSession = true
        resetSessionState()
        let outcome = await openFreshOutcome(account, bind: {
            try await MiloApi.resumeSession($0, id: id)
        }, afterBind: { _ in })
        switch outcome {
        case .opened:
            return true
        case .failed:
            reopening = false
            switchingSession = false
            preservedNoteOnNextReady = note
            client.connect(to: account)
            return false
        case .superseded:
            return false
        }
    }

    /**
     Where a session left off, for the card a long press lifts. A read: it does not open
     the session, move the chat or touch the daemon's own state, so looking at a session
     is not a visit to it. Throws, and the card says the reason rather than nothing — a
     card that went quiet would read as a session with nothing in it.
     */
    func peek(_ id: String) async throws -> [PeekLine] {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.sessionPeek(account, id: id)
    }

    /**
     Opens the session a tapped reply notice named, if one is waiting, and answers whether
     it did. A notice is about one answer in one session, so the app goes to that session
     rather than starting the fresh one it otherwise opens with — the chat calls this where
     it would have begun a new session, and again when a tap arrives with the app already
     up. The answer is also what the person came to read, so the open is marked as one of
     these and the chat lands on the end of the thread for it.
     */
    func openPendingSession() async -> Bool {
        guard let id = pendingSession else { return false }
        pendingSession = nil
        openedFromNotice = true
        let opened = await resume(id)
        // Marked only where it is true: a session that could not be opened leaves the chat
        // where it was, and the next one it opens is that person's own doing.
        if !opened { openedFromNotice = false }
        return opened
    }

    /**
     Opens a session on a conversation the daemon has not seen. The browser mints a
     conversation id for each session it opens, and the phone must too: the daemon
     leaves a scope it is already bound to alone — and will not swap the session of one
     with a turn running underneath it — so a switch, or a new session, has to be a new
     scope with the session bound to it. The account is saved only once the daemon has
     taken it, so a call that fails leaves the phone where it was — and answers whether it
     opened, which is what tells a caller the phone moved at all.
     */
    private enum OpenFreshOutcome {
        case opened
        case failed
        case superseded
    }

    @discardableResult
    private func openFresh(_ account: Account, bind: (Account) async throws -> Void) async -> Bool {
        await openFreshOutcome(account, bind: bind, afterBind: { _ in }) == .opened
    }

    private func openFreshOutcome<T>(
        _ account: Account,
        bind: (Account) async throws -> T,
        afterBind: (T) -> Void
    ) async -> OpenFreshOutcome {
        sessionTransitionEpoch += 1
        let epoch = sessionTransitionEpoch
        preservedNoteOnNextReady = nil
        var next = account
        next.chatId = AccountStore.freshChatId()
        do {
            let bound = try await bind(next)
            guard epoch == sessionTransitionEpoch else { return .superseded }
            afterBind(bound)
            AccountStore.save(next)
            phase = .chat(next)
            await reopen(next)
            return .opened
        } catch {
            guard epoch == sessionTransitionEpoch else { return .superseded }
            failed(error)
            return .failed
        }
    }

    func delete(_ id: String) async {
        guard let account else { return }
        do {
            // Move off it first, and only delete once that worked: the daemon refuses
            // to remove the session its conversation is bound to, and ending up on one
            // the delete removed is worse than not deleting at all — the browser's own
            // order, for the browser's own reason.
            if id == sessionId {
                sessionTransitionEpoch += 1
                preservedNoteOnNextReady = nil
                // Onto a fresh conversation, so the move lands even while a turn runs
                // on the session being left.
                var next = account
                next.chatId = AccountStore.freshChatId()
                try await MiloApi.newSession(next)
                AccountStore.save(next)
                phase = .chat(next)
                await reopen(next)
            }
            try await MiloApi.deleteSession(account, id: id)
            await refreshSessions()
        } catch {
            failed(error)
        }
    }

    /// The shared host export, delivered into the phone's native share/Files flow.
    private var exportingSession = false

    func export(_ id: String) async {
        guard let account, !exportingSession else { return }
        exportingSession = true
        defer { exportingSession = false }
        do {
            guard let document = try await MiloApi.exportSession(account, id: id) else {
                note = Note("Nothing to export yet — this Session has no log.")
                return
            }
            guard let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                .flatMap(\.windows).first(where: \.isKeyWindow),
                  var presenter = window.rootViewController else {
                note = Note("Could not open the export sheet. Try again.")
                return
            }
            while let presented = presenter.presentedViewController { presenter = presented }
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let file = directory.appendingPathComponent((document.name as NSString).lastPathComponent)
            try document.content.write(to: file, atomically: true, encoding: .utf8)
            let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
            share.popoverPresentationController?.sourceView = presenter.view
            share.popoverPresentationController?.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
            share.completionWithItemsHandler = { [weak self] _, completed, _, error in
                Task { @MainActor in
                    do { try FileManager.default.removeItem(at: directory) }
                    catch { self?.failed(error) }
                    if let error { self?.failed(error) }
                    else if completed { self?.note = Note("Export shared.", failed: false) }
                }
            }
            presenter.present(share, animated: true)
        } catch {
            failed(error)
        }
    }

    /// The id this session goes by on the machine hosting Milo — the handle to name
    /// it from a shell, or hand to another surface. It is not the words on the row, so
    /// the menu offers it by name and the app says it landed, the same line export
    /// raises; a copy the pasteboard refused would otherwise leave the reader
    /// believing the id is in hand when it never was.
    func copyId(_ id: String) {
        guard !id.isEmpty else { return }
        UIPasteboard.general.string = id
        note = Note("Session ID copied", failed: false)
    }

    /// Taking the line back off the screen. A notice says what just happened and then gets
    /// out of the way — by the tap on its own way out, or when its own life runs out — so an
    /// action does not leave a sentence standing over the composer after it. The browser's
    /// notice keeps the same life.
    func dismissNote() {
        note = nil
    }

    /// A line the app has to say, raised from a screen: a file the daemon could not take is
    /// refused where it was chosen, rather than left to fail later where the person is not
    /// looking. A failure unless the caller says otherwise, like nearly every line here.
    func showNote(_ text: String, failed: Bool = true) {
        note = Note(text, failed: failed)
    }

    func rename(_ id: String, to name: String) async {
        guard let account else { return }
        do {
            try await MiloApi.renameSession(account, id: id, title: name)
            await refreshSessions()
        } catch {
            failed(error)
        }
    }

    /**
     Forking: the session is cut at a turn and this conversation is bound to the copy,
     so the next turn is said from there instead. Nothing is lost — the session it was
     cut from keeps its place in the drawer — and nothing is deleted.
     */
    func fork(from turn: Int) async {
        await transitionTurn(from: turn, then: nil, rewind: false)
    }

    /// Asking again from an earlier point: rewinds the same session in place
    /// and sends the prompt again into it.
    @discardableResult
    func regenerate(prompt: String, upToTurn: Int, mentions: [MessageMentionRef] = []) async -> Bool {
        await transitionTurn(from: upToTurn, then: prompt, mentions: mentions, rewind: true)
    }

    @discardableResult
    private func transitionTurn(
        from turn: Int,
        then prompt: String?,
        mentions: [MessageMentionRef] = [],
        rewind: Bool
    ) async -> Bool {
        guard let account, !sessionId.isEmpty else { return false }
        sessionTransitionEpoch += 1
        let epoch = sessionTransitionEpoch
        preservedNoteOnNextReady = nil
        let from = sessionId
        clearOwed()
        owed = prompt
        owedMentions = mentions
        var next = account
        next.chatId = AccountStore.freshChatId()
        do {
            if rewind {
                try await MiloApi.rewindSession(next, id: from, upToTurn: turn)
            } else {
                try await MiloApi.forkSession(next, id: from, upToTurn: turn)
            }
            guard epoch == sessionTransitionEpoch else { return false }
            AccountStore.save(next)
            phase = .chat(next)
            await reopen(next)
            return true
        } catch {
            guard epoch == sessionTransitionEpoch else { return false }
            clearOwed()
            failed(error)
            return false
        }
    }

    /// Clears the visible state of the session being left before opening the next one.
    /// `keepingThread` leaves the words on screen until the handshake brings the session
    /// being opened: a switch that cleared here would slide the card over an empty chat
    /// and fill it in a moment later, which reads as a flash. A fresh session clears at
    /// once instead — there is nothing of it to wait for.
    private func resetSessionState(keepingThread: Bool = false) {
        client.disconnect()
        clearPendingFrames()
        threadKept = keepingThread
        if !keepingThread {
            messages = []
            // An empty id is the socket forgetting its session before the next one
            // answers. A kept thread keeps it too: the screen is still that session
            // until the handshake names the next, and an id going out and back in
            // would make the thread jump to its top under the card.
            sessionId = ""
        }
        pending = nil
        began = false
        busy = false
        planMode = false
        planProposed = false
        // The turn being left is not what this phone waits on any more: the system is let go
        // of it rather than held open for an answer this chat no longer draws.
        continuedTurn.end()
        // The ideas belonged to the session being left; the daemon draws new ones for
        // the one the socket is about to replay.
        ideas = []
        // The jobs belonged to that session too, and the handshake that follows brings
        // the new one's own — so the strip never stands showing the strip of the chat
        // that was left.
        jobs = []
        // And the panel: its tabs are the ones the session being left had open, and the
        // handshake brings the new session's own. The preference is left alone — it says
        // what this person wants, not what that session was showing.
        panel = nil
        // And the project: it belongs to the session being left, and the handshake that
        // follows says the one being opened's. A bar naming the old folder over a new chat
        // would be naming work that is not happening.
        sessionProject = nil
        sessionBot = nil
        turnSawBotStart = false
        justSteeredText = nil
    }

    /// After the bound session changes, the socket is reopened so the daemon
    /// replays the session that is actually bound now.
    private func reopen(_ account: Account) async {
        if !reopening {
            reopening = true
            resetSessionState(keepingThread: true)
        }
        client.connect(to: account)
    }

    // MARK: - Routines

    /// Re-reads the routines and re-schedules the phone's reminders from what came back.
    /// The one place a reminder is written, so a routine that is paused or removed takes
    /// its reminders with it.
    func refreshRoutines() async {
        guard let account else { return }
        routinesLoading = true
        defer { routinesLoading = false }
        do {
            routines = try await MiloApi.routines(account)
            routinesError = nil
            await notifications.sync(routines)
        } catch is CancellationError {
            return
        } catch {
            if consumeConnectionError(error) {
                routinesError = nil
            } else {
                routinesError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }

    /**
     Whether the phone may raise a notification at all: nil until the person has been
     asked. Kept here rather than read off the notifier because the screens that draw it
     — the routines list's own line, the reply notice's footer — watch this model, and a
     permission that moved behind their back would leave them saying the wrong thing.
     */
    private(set) var notificationsAllowed: Bool?

    /// Asks for the permission the reminders need, once, when that screen first opens,
    /// then schedules from the routines already read.
    func askToRemind() async {
        notificationsAllowed = await notifications.requestAuthorization()
        await notifications.sync(routines)
    }

    /// The same ask, from the control that turns the reply notice on: a switch that
    /// promises a banner is where to ask for what one needs, and the answer is taken
    /// either way so the switch can say when the phone has refused.
    func askToNotify() async {
        notificationsAllowed = await notifications.requestAuthorization()
    }

    /// The system's own reading, without prompting — what opening the settings screen
    /// reads, so a switch left on from an earlier run is not promising a banner in
    /// silence.
    func readNotificationPermission() async {
        notificationsAllowed = await notifications.authorization()
    }

    /// Fires one now and re-reads the list, so the caller can open the run it made.
    func runRoutine(_ id: String, async: Bool = false) async -> RoutineRunResult? {
        guard let account else { return nil }
        do {
            let result = try await MiloApi.runRoutine(account, id: id, async: async)
            await refreshRoutines()
            return result
        } catch {
            routinesError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    func routineRunStatus(_ id: String) async throws -> RoutineRunStatus {
        guard let account else { throw ApiError.refused("Connect to a server first.") }
        return try await MiloApi.routineRunStatus(account, id: id)
    }

    func setRoutineEnabled(_ id: String, enabled: Bool) async {
        guard let account else { return }
        do {
            try await MiloApi.setRoutineEnabled(account, id: id, enabled: enabled)
            await refreshRoutines()
        } catch {
            routinesError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func updateRoutine(_ update: RoutineUpdate) async -> String? {
        guard let account else { return "Connect to a server first." }
        do {
            try await MiloApi.updateRoutine(account, update: update)
            await refreshRoutines()
            return nil
        } catch {
            return (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func removeRoutine(_ id: String) async {
        guard let account else { return }
        do {
            try await MiloApi.removeRoutine(account, id: id)
            await refreshRoutines()
        } catch {
            routinesError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    /// One routine's run history and a run read back whole. Throwing rather than noted:
    /// the surface that asked keeps its own error, so a failed page never replaces the
    /// list that is already there.
    func routineRuns(_ id: String, offset: Int, limit: Int) async throws -> RoutineRuns {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.routineRuns(account, id: id, offset: offset, limit: limit)
    }

    func routineTranscript(_ id: String) async throws -> [WireMessage] {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.routineTranscript(account, id: id)
    }

    func routineFeed() async throws -> [RoutineFeedEntry] {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.routineFeed(account)
    }

    // MARK: - Task lists

    func refreshTaskLists() async {
        guard let account else { return }
        taskListsLoading = true
        defer { taskListsLoading = false }
        do {
            taskLists = try await MiloApi.taskLists(account)
            taskListsError = nil
        } catch is CancellationError {
            return
        } catch {
            if consumeConnectionError(error) {
                taskListsError = nil
            } else {
                taskListsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }

    @discardableResult
    func createTaskList(name: String) async -> Bool {
        await actOnTaskLists(["action": "create", "name": name])
    }

    @discardableResult
    func renameTaskList(name: String, newName: String) async -> Bool {
        await actOnTaskLists(["action": "rename", "name": name, "newName": newName])
    }

    @discardableResult
    func deleteTaskList(name: String) async -> Bool {
        await actOnTaskLists(["action": "delete", "name": name])
    }

    @discardableResult
    func addTaskItem(listName: String, item: String) async -> Bool {
        await actOnTaskLists(["action": "add", "name": listName, "item": item])
    }

    @discardableResult
    func reopenTaskItem(listName: String, itemId: String) async -> Bool {
        await actOnTaskLists(["action": "reopen", "name": listName, "itemId": itemId])
    }

    @discardableResult
    func completeTaskItem(listName: String, itemId: String) async -> Bool {
        await actOnTaskLists(["action": "complete", "name": listName, "itemId": itemId])
    }

    @discardableResult
    func removeTaskItem(listName: String, itemId: String) async -> Bool {
        await actOnTaskLists(["action": "remove", "name": listName, "itemId": itemId])
    }

    /// One action, the whole set back: the daemon's store is the one that decides.
    private func actOnTaskLists(_ body: [String: String]) async -> Bool {
        guard let account else { return false }
        taskListsSaving = true
        taskListsError = nil
        defer { taskListsSaving = false }
        do {
            let outcome = try await MiloApi.taskListAction(account, body)
            taskLists = outcome.lists
            return true
        } catch is URLError, ApiError.unreachable {
            connectionSaid = true
            return false
        } catch {
            taskListsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return false
        }
    }

    // MARK: - Projects

    func setSessionFolder(_ path: String?) async -> Bool {
        guard let account else {
            showNote("This phone is not paired with a daemon — pair it again to change the Session folder.")
            return false
        }
        guard !busy, !sessionId.isEmpty else {
            showNote("Wait for the Session to finish before changing its folder.")
            return false
        }
        do {
            try await MiloApi.setSessionFolder(account, id: sessionId, path: path)
            await reopen(account)
            await refreshProjects()
            await refreshSessions()
            return true
        } catch {
            failed(error)
            return false
        }
    }

    func refreshProjects() async {
        guard let account else { return }
        projectsSeq += 1
        let mine = projectsSeq
        projectsReads += 1
        projectsLoading = true
        defer {
            projectsReads -= 1
            projectsLoading = projectsReads > 0
        }
        do {
            let next = try await MiloApi.projects(account)
            // A read asked before a create, rename or remove has the older answer; the
            // write already drew the list it answered with.
            guard mine == projectsSeq else { return }
            projects = next
            projectsError = nil
            projectsRead = true
            Task { await refreshSessions() }
        } catch is URLError, ApiError.unreachable {
            guard mine == projectsSeq else { return }
            // The socket's own glass pill already speaks for a connection that is down or
            // reconnecting; saying it again in the list would draw two notices for one outage.
            connectionSaid = true
            projectsError = nil
        } catch {
            guard mine == projectsSeq else { return }
            projectsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    /// Creating one, renaming one, and dropping one all answer the daemon's own
    /// sentence, so the screen shows what the store said instead of a wording of its own.
    @discardableResult
    func createProject(folder: String) async -> String? {
        await actOnProjects(["action": "add", "path": folder])
    }

    @discardableResult
    func renameProject(id: String, name: String) async -> String? {
        await actOnProjects(["action": "update", "id": id, "name": name])
    }

    @discardableResult
    func setProjectIcon(id: String, icon: String) async -> String? {
        await actOnProjects(["action": "update", "id": id, "icon": icon])
    }

    @discardableResult
    func removeProject(id: String) async -> String? {
        await actOnProjects(["action": "remove", "id": id])
    }

    /// One action, the whole list back: the daemon's store is the one that decides. What
    /// it answered is returned, and a refusal is left in `projectsError`.
    private func actOnProjects(_ body: [String: String]) async -> String? {
        guard let account else {
            projectsError = "This phone is not paired with a daemon — pair it again to work with projects."
            return nil
        }
        // Anything a read was already bringing back was asked before this write; its
        // answer is the older one, and drawing it would make the write look undone.
        projectsSeq += 1
        projectsSaving = true
        projectsError = nil
        defer { projectsSaving = false }
        do {
            let outcome = try await MiloApi.projectAction(account, body)
            projects = outcome.projects
            projectsRead = true
            Task { await refreshSessions() }
            return outcome.result
        } catch is URLError, ApiError.unreachable {
            connectionSaid = true
            // The pill says the connection is down; this says what it meant for the act
            // the person just took, which the pill cannot.
            projectsError = "The connection dropped before the change was saved."
            return nil
        } catch {
            projectsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    /// One level of the daemon's own folders, for the picker a project is chosen with.
    /// Throws, so the sheet that asked says the reason inside itself.
    func browseFolders(_ path: String?) async throws -> FolderListing {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.browseFolders(account, path: path)
    }

    /// A project's folder as a tree, for the Work screen. Throws, so the page that asked
    /// says the reason inside itself rather than drawing an empty folder.
    func projectTree(_ id: String) async throws -> WorkTree {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.projectTree(account, id: id)
    }

    /// A folder made in a project's folder. Throws, so the section that asked says the
    /// reason; what comes back is the whole tree, drawn without a second read.
    func projectFolder(_ id: String, parent: String, name: String) async throws -> WorkTree {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.projectFolder(account, id: id, parent: parent, name: name)
    }

    /// A folder made while choosing one, answered with the listing inside it.
    func createFolder(_ parent: String, name: String) async throws -> FolderListing {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.createFolder(account, parent: parent, name: name)
    }

    /// One page of a project's file. `offset` continues a longer file; where the page
    /// stopped and how much is left are the daemon's own numbers.
    func projectFile(_ id: String, path: String, offset: Int? = nil) async throws -> WorkFilePage {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.projectFile(account, id: id, path: path, offset: offset)
    }

    /// What a project's folder has changed, read from its own repository. Throws, so
    /// the page that asked says the reason inside itself.
    func projectDiff(_ id: String) async throws -> WorkDiff {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.projectDiff(account, id: id)
    }

    /// Whether a project's folder carries rules of its own, and the words that ask for them.
    /// Throws, so the page that asked says the reason inside itself.
    func projectRules(_ id: String) async throws -> ProjectRules {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.projectRules(account, id: id)
    }

    /// Recording what a project's folder holds now as its first state — the person's own
    /// act on their own folder, so nothing asks. Throws, and the page says the reason
    /// inside itself.
    func startTracking(_ id: String) async throws -> WorkDiff {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.projectTrack(account, id: id)
    }

    /**
     Opens a work session in a project: `newSession`'s move, with the folder the session
     works in. The daemon binds this conversation to that project, so the chat that comes
     back to is the ordinary one, working there.
     */
    @discardableResult
    func startWorkSession(project: String, plan: Bool = false) async -> Bool {
        guard let account else { return false }
        return await openFresh(account) { try await MiloApi.newSession($0, project: project, plan: plan) }
    }

    @discardableResult
    func startBotSession(botId: String) async -> Bool {
        guard let account else { return false }
        return await openFresh(account) { try await MiloApi.newSession($0, botId: botId) }
    }

    func refreshCrewBots() async {
        guard let account else { return }
        if let loaded = try? await MiloApi.crew(account) {
            crewBots = loaded
            if let current = sessionBot, let updated = loaded.first(where: { $0.id == current.id }) {
                sessionBot = updated
            }
        }
    }

    // MARK: - Models

    func openPicker() async {
        guard let account else { return }
        modelApplyError = nil
        do {
            if providers.isEmpty { providers = try await MiloApi.providers(account) }
            let wanted = providers.contains { $0.id == providerId } ? providerId : (providers.first?.id ?? "")
            await loadModels(from: wanted)
        } catch {
            modelsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            models = []
        }
    }

    private var modelCatalogRequest = 0
    private(set) var catalogProvider = ""
    private(set) var modelApplying = false
    private(set) var modelApplyError: String?

    func loadModels(from provider: String) async {
        guard let account else { return }
        modelCatalogRequest += 1
        let request = modelCatalogRequest
        catalogProvider = provider
        models = []
        modelsLoading = true
        modelsError = nil
        defer { if request == modelCatalogRequest { modelsLoading = false } }
        do {
            let catalog = try await MiloApi.models(account, provider: provider)
            guard request == modelCatalogRequest else { return }
            models = catalog
        } catch {
            guard request == modelCatalogRequest else { return }
            models = []
            // Kept here as well as said in the note: the picker is a sheet over the
            // screen the note is drawn on, so the note alone says it where nobody is
            // looking.
            modelsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            failed(error)
        }
    }

    func choose(_ model: String, from provider: String? = nil) async -> Bool {
        guard let account, !modelApplying else { return false }
        modelApplying = true
        modelApplyError = nil
        defer { modelApplying = false }
        do {
            // A model id belongs to the provider that serves it: picking one from
            // another provider's list moves the install there first.
            if let provider, !provider.isEmpty, provider != providerId {
                if let landed = try await MiloApi.setProvider(account, provider: provider) {
                    providerId = landed
                }
            }
            try await MiloApi.setModel(account, model: model)
            modelName = model
            return true
        } catch {
            modelApplyError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            do {
                let overview = try await MiloApi.overview(account)
                if let current = overview.live?.model { modelName = current }
                if let current = overview.live?.provider { providerId = current }
            } catch {
                modelApplyError = (modelApplyError ?? "Could not apply the model.") + " The current selection could not be confirmed. Reopen the picker after reconnecting."
            }
            return false
        }
    }

    // MARK: - Settings values

    /// One chat channel as the screen edits it: whether it runs, and who may talk to it.
    struct GatewaySettings: Equatable {
        var enabled = false
        var allowlist: [String] = []
    }

    /// Where the browser chat listens. Read by `milo serve` when it starts.
    struct WebSettings: Equatable {
        var enabled = true
        var host = "127.0.0.1"
        var port = 7717
    }

    /// How the transcript is kept. The defaults are the schema's own.
    struct SessionsSettings: Equatable {
        var compactAt = 0.7
        var contextWindow: Int?
        var maxInputTokens = 12000
        var keepTurns = 8
        var compaction = true
        var maxSessions = 50
        var generateTitles = true
        var titleModel: String?
    }

    /// The policy that applies to every tool that can cause an effect. The reviewer's
    /// threshold belongs to `auto`; the lists outrank a config rule.
    struct PermissionsSettings: Equatable {
        var mode = "ask"
        var allow: [String] = []
        var deny: [String] = []
        var jevThreshold = 0.35
    }

    /// The decision model a review is asked of. Applied on the next start.
    struct ClassifierSettings: Equatable {
        var backend = "commandcode"
        var model: String?
        var url: String?
    }

    // MARK: - Settings

    private(set) var settingsLoading = false
    private(set) var settingsError: String?
    private(set) var effort = "medium"
    private(set) var permissionMode = "ask"
    private(set) var toolDisplay = "full"
    private(set) var thinking = "expanded"
    private(set) var genui = true
    private static let localPaletteKey = "milo-palette"
    private(set) var localPalette: MiloPaletteId = MiloPaletteId.resolve(UserDefaults.standard.string(forKey: "milo-palette"))
    private(set) var paletteSync = false
    private(set) var sharedPalette: MiloPaletteId = .defaultPalette

    var effectivePalette: MiloPaletteId {
        paletteSync ? sharedPalette : localPalette
    }

    private func applyEffectivePalette() {
        MiloTheme.activePalette = effectivePalette
    }

    private func applySharedPaletteState(sync: Bool, palette: String?) {
        paletteSync = sync
        sharedPalette = MiloPaletteId.resolve(palette)
        applyEffectivePalette()
    }

    // Keys, and the edges of the install
    private(set) var auth: SettingsOverview.Auth?
    private(set) var webToken: SettingsOverview.WebToken?
    private(set) var presets: [SettingsOverview.Preset] = []
    private(set) var chatGpt: SettingsOverview.ChatGpt?
    private(set) var providerAccounts: [String: [SettingsOverview.ProviderAccountSummary]] = [:]
    /** The one-time code while a sign-in is waiting, so the screen can draw it. */
    private(set) var chatGptLogin: SettingsOverview.ChatGptLogin?
    private var chatGptPoll: Task<Void, Never>?
    /** The provider entries last read from the daemon, for the one the app adds itself. */
    private(set) var providerEntries: [String: SettingsOverview.ProviderConfig] = [:]

    var customProviders: [(id: String, config: SettingsOverview.ProviderConfig)] {
        let builtIn = Set(presets.map(\.id))
        return providerEntries
            .filter { id, _ in !builtIn.contains(id) && id != "groq" }
            .map { (id: $0.key, config: $0.value) }
            .sorted {
                ($0.config.name ?? $0.id).localizedCaseInsensitiveCompare($1.config.name ?? $1.id) == .orderedAscending
            }
    }
    private(set) var gateways: [String: GatewaySettings] = [:]
    private(set) var web = WebSettings()
    private(set) var transcript = SessionsSettings()
    private(set) var permissions = PermissionsSettings()
    private(set) var classifier = ClassifierSettings()
    private(set) var classifierBackends: [String] = []

    // Memory
    private(set) var memoryRecallLimit: Int?
    private(set) var memoryDerive = true
    private(set) var memoryEmbedding: SettingsOverview.Embedding?
    private(set) var memoryStats: MemoryStats?
    private(set) var memoryNotes: [MemoryNote]?
    private(set) var memoryNotesMore = false
    private var memoryNotesRequest = 0

    // Tools
    private(set) var searchProvider = "off"
    private(set) var searchReport: SearchReport?
    private(set) var credentials: [CredentialStatus] = []

    func missingCredential(_ id: String) -> CredentialStatus? {
        credentials.first { $0.id == id && $0.state == "missing" }
    }

    func hasMissingCredential(in areas: Set<String>) -> Bool {
        if credentials.contains(where: { areas.contains($0.area) && $0.state == "missing" }) {
            return true
        }
        if areas.contains("search"), searchMissingKey { return true }
        if areas.contains("google"), googleReport?.kind == "wanted" { return true }
        return false
    }

    var searchMissingKey: Bool {
        if let report = searchReport, report.provider == searchProvider {
            return report.kind == "missing-key"
        }
        return searchProvider != "off" && auth?.search[searchProvider]?.set != true
    }
    private(set) var googleEnabled = false
    private(set) var googleReport: GoogleReport?
    private(set) var extensionGuide: SettingsOverview.ExtensionGuide?
    private(set) var updateSummary: UpdateBadgeSummary?
    private(set) var updatesTick = 0
    private(set) var browserEnabled = false
    private(set) var browserEngine = "chromium"
    private(set) var browserHeadless = false
    private(set) var browserChromePath: String?
    private(set) var browserProfileDir: String?
    private(set) var browserCdpUrl: String?
    private(set) var browserKeepSnapshots = 3
    private(set) var computerEnabled = false
    private(set) var computerStatus: SettingsOverview.ComputerStatus?
    private(set) var detectedBrowsers: [DetectedBrowser]?
    private(set) var detectedProfiles: [DetectedProfile]?
    private(set) var mcpReport: McpReport?

    // Skills
    private(set) var installedSkills: [InstalledSkill] = []
    private(set) var popularSkills: [PopularSkill] = []
    private(set) var popularSkillsLoading = false
    private(set) var skillChoices: [String]?
    private var popularSkillsLoadedForDaemon: String?
    private var popularSkillsRequest = 0
    private(set) var settingsLoadedForDaemon: String?
    private var settingsRequest = 0

    // Long-running setup job (embeddings, browser download, profile copy, MCP check)
    private(set) var setupJob: SetupJobStatus?

    // What the daemon said it accepts. Without it the control offers only what is
    // running — never a set this app made up.
    private(set) var permissionModes: [String] = []
    private(set) var toolLevels: [String] = []
    private(set) var thinkingLevels: [String] = []
    private(set) var efforts: [String] = []
    private(set) var searchProviders: [String] = []
    private(set) var searchProviderOptions: [SettingsOverview.SearchProviderOption] = []

    func ensureSettingsLoaded() async {
        guard let account else { return }
        if settingsLoadedForDaemon != account.display {
            await loadSettings()
        }
    }

    /// Reads the whole screen in one call. What the runtime is running wins over
    /// what the file says: a chat command moves the running one first.
    func loadSettings() async {
        guard let account else { return }
        let daemon = account.display
        settingsRequest += 1
        let request = settingsRequest
        settingsLoading = true
        settingsError = nil
        defer { if request == settingsRequest { settingsLoading = false } }
        do {
            let overview = try await MiloApi.overview(account)
            guard request == settingsRequest, self.account?.display == daemon else { return }
            if modelName.isEmpty, let running = overview.live?.model, !running.isEmpty {
                modelName = running
            }
            effort = overview.live?.effort ?? overview.config?.reasoningEffort ?? "medium"
            permissionMode = overview.live?.permissionMode ?? overview.config?.permissions?.mode ?? "ask"
            toolDisplay = overview.config?.display?.tools ?? "full"
            thinking = overview.config?.display?.thinking ?? "expanded"
            genui = overview.config?.display?.genui ?? true
            if let palette = overview.config?.palette {
                applySharedPaletteState(sync: palette.sync ?? false, palette: palette.palette)
            }

            auth = overview.auth
            webToken = overview.webToken
            presets = overview.presets ?? []
            chatGpt = overview.chatgpt
            providerAccounts = overview.providerAccounts ?? [:]
            providerEntries = overview.config?.providers ?? [:]

            // Only the channels the screen offers, so a name the daemon does not carry
            // reads as off rather than as a row that vanished.
            let configured = overview.config?.gateways ?? [:]
            gateways = ["telegram", "discord"].reduce(into: [:]) { out, name in
                let entry = configured[name]
                out[name] = GatewaySettings(enabled: entry?.enabled ?? false, allowlist: entry?.allowlist ?? [])
            }

            let web = overview.config?.web
            self.web = WebSettings(
                enabled: web?.enabled ?? true,
                host: web?.host ?? "127.0.0.1",
                port: web?.port ?? 7717
            )

            let sessions = overview.config?.sessions
            self.transcript = SessionsSettings(
                compactAt: sessions?.compactAt ?? 0.7,
                contextWindow: sessions?.contextWindow,
                maxInputTokens: sessions?.maxInputTokens ?? 12000,
                keepTurns: sessions?.keepTurns ?? 8,
                compaction: sessions?.compaction ?? true,
                maxSessions: sessions?.maxSessions ?? 50,
                generateTitles: sessions?.generateTitles ?? true,
                titleModel: sessions?.titleModel
            )

            let policy = overview.config?.permissions
            permissions = PermissionsSettings(
                mode: overview.live?.permissionMode ?? policy?.mode ?? "ask",
                allow: policy?.allow ?? [],
                deny: policy?.deny ?? [],
                jevThreshold: policy?.jevThreshold ?? 0.35
            )

            let classifier = overview.config?.classifier
            self.classifier = ClassifierSettings(
                backend: classifier?.backend ?? "commandcode",
                model: classifier?.model,
                url: classifier?.url
            )
            classifierBackends = overview.options?.classifierBackends ?? [self.classifier.backend]

            memoryRecallLimit = overview.config?.memory?.recallLimit
            memoryDerive = overview.config?.memory?.derive ?? true
            memoryEmbedding = overview.config?.memory?.embedding
            memoryStats = overview.memoryStats

            searchProvider = overview.config?.search?.provider ?? "off"
            searchReport = overview.search
            credentials = overview.credentials ?? []
            googleEnabled = overview.config?.google?.enabled ?? false
            googleReport = overview.google

            extensionGuide = overview.extensionGuide
            updateSummary = overview.updates
            browserEnabled = overview.config?.browser?.enabled ?? false
            browserEngine = overview.config?.browser?.engine == "blood" ? "blood" : "chromium"
            browserHeadless = overview.config?.browser?.headless ?? false
            browserChromePath = overview.config?.browser?.chromePath
            browserProfileDir = overview.config?.browser?.profileDir
            browserCdpUrl = overview.config?.browser?.cdpUrl
            browserKeepSnapshots = overview.config?.browser?.keepSnapshots ?? 3
            computerEnabled = overview.config?.computer?.enabled ?? false
            computerStatus = overview.computer
            mcpReport = overview.mcp

            installedSkills = overview.skills ?? []
            settingsLoadedForDaemon = daemon

            permissionModes = overview.options?.permissionModes ?? [permissionMode]
            toolLevels = overview.options?.toolLevels ?? [toolDisplay]
            thinkingLevels = overview.options?.thinkingLevels ?? [thinking]
            efforts = overview.options?.efforts ?? [effort]
            searchProviders = overview.options?.searchProviders ?? [searchProvider]
            searchProviderOptions = overview.options?.searchProviderOptions ?? []
        } catch is CancellationError {
            return
        } catch {
            guard request == settingsRequest, self.account?.display == daemon else { return }
            if consumeConnectionError(error) {
                settingsError = nil
            } else {
                settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }

    func refreshUpdateSummary() async {
        guard let account else { return }
        if let summary = try? await MiloApi.updateSummary(account) {
            updateSummary = summary
        }
    }

    func setUpdateCheckInterval(_ minutes: Int) async throws -> Int {
        guard let account else { throw ApiError.badAddress }
        let res = try await MiloApi.setUpdateCheckInterval(account, minutes: minutes)
        updateSummary = res.summary
        return res.checkIntervalMinutes
    }

    func loadUpdateStatus() async throws -> UpdateOverview {
        guard let account else { throw ApiError.badAddress }
        let status = try await MiloApi.updateStatus(account)
        let incoming = (status.lastCheck?.upToDate == false) ? (status.lastCheck?.incoming ?? 0) : 0
        updateSummary = UpdateBadgeSummary(
            version: status.installed.version,
            commit: status.installed.commit,
            branch: status.installed.branch == "HEAD" ? nil : status.installed.branch,
            active: status.active,
            hasUpdate: incoming > 0,
            incoming: incoming,
            canRollback: status.rollbackTarget != nil,
            checkIntervalMinutes: status.checkIntervalMinutes
        )
        return status
    }

    func checkForUpdates() async throws -> UpdateCheckResult {
        guard let account else { throw ApiError.badAddress }
        let result = try await MiloApi.updateCheck(account)
        let incoming = result.upToDate ? 0 : result.incoming
        updateSummary = UpdateBadgeSummary(
            version: updateSummary?.version ?? "",
            commit: result.currentCommit,
            branch: result.branch,
            active: updateSummary?.active ?? false,
            hasUpdate: incoming > 0,
            incoming: incoming,
            canRollback: updateSummary?.canRollback ?? false,
            checkIntervalMinutes: updateSummary?.checkIntervalMinutes
        )
        return result
    }

    func startUpdate(force: Bool = false) async throws -> UpdateLaunchResponse {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.updateStart(account, force: force)
    }

    func rollbackUpdate() async throws -> UpdateLaunchResponse {
        guard let account else { throw ApiError.badAddress }
        return try await MiloApi.updateRollback(account)
    }

    func setEffort(_ value: String) async {
        if await write({ try await MiloApi.setEffort($0, effort: value) }) { effort = value }
    }

    func setToolDisplay(_ value: String) async {
        guard await write({ try await MiloApi.saveConfig($0, ["display": ["tools": value]]) })
        else { return }
        toolDisplay = value
    }

    func setThinking(_ value: String) async {
        guard await write({ try await MiloApi.saveConfig($0, ["display": ["thinking": value]]) })
        else { return }
        thinking = value
    }

    func setGenui(_ value: Bool) async {
        guard await write({ try await MiloApi.saveConfig($0, ["display": ["genui": value]]) })
        else { return }
        genui = value
    }

    func setPalette(_ value: MiloPaletteId) async {
        if !paletteSync {
            UserDefaults.standard.set(value.rawValue, forKey: Self.localPaletteKey)
            localPalette = value
            applyEffectivePalette()
            return
        }
        guard await write({ try await MiloApi.saveConfig($0, ["palette": ["sync": true, "palette": value.rawValue]]) })
        else { return }
        sharedPalette = value
        applyEffectivePalette()
    }

    func setPaletteSync(_ sync: Bool) async {
        if sync {
            let chosen = effectivePalette
            guard await write({ try await MiloApi.saveConfig($0, ["palette": ["sync": true, "palette": chosen.rawValue]]) })
            else { return }
            paletteSync = true
            sharedPalette = chosen
            applyEffectivePalette()
            return
        }
        guard await write({ try await MiloApi.saveConfig($0, ["palette": ["sync": false]]) })
        else { return }
        paletteSync = false
        applyEffectivePalette()
    }

    // MARK: - Keys and the edges of the install

    /// Stores one key on the machine that runs Milo, then reads the overview back so the
    /// mask on screen is the daemon's own rather than a copy this app made up.
    func saveSecret(group: String, id: String, value: String) async -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        guard await write({ try await MiloApi.saveSecret($0, group: group, id: id, value: trimmed) })
        else { return false }
        await loadSettings()
        return true
    }

    func removeSecret(group: String, id: String) async {
        guard await write({ try await MiloApi.removeSecret($0, group: group, id: id) }) else { return }
        await loadSettings()
    }

    func readWebToken() async -> String? {
        guard let account else { return nil }
        do {
            return try await MiloApi.webToken(account).token
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    func saveCustomProvider(
        id: String?,
        name: String,
        baseURL: String,
        wire: String,
        keyless: Bool,
        apiKey: String?
    ) async -> Bool {
        guard await write({
            try await MiloApi.saveProvider($0, id: id, name: name, baseURL: baseURL, wire: wire, keyless: keyless, apiKey: apiKey)
        }) else { return false }
        providers = []
        await loadSettings()
        return true
    }

    func removeCustomProvider(id: String) async -> Bool {
        guard await write({ try await MiloApi.removeProvider($0, id: id) }) else { return false }
        providers = []
        await loadSettings()
        return true
    }

    // MARK: - ChatGPT sign-in

    /**
     Starts the one-time-code sign-in. The daemon asks OpenAI for a code, the
     phone shows it, and a poll waits for the grant to land — the browser flow's
     loopback callback is on the daemon's machine, not necessarily this phone's.
     */
    func signInChatGpt(fresh: Bool = false) async {
        guard let account else { return }
        settingsError = nil
        chatGptLogin = nil
        do {
            let answer = try await MiloApi.chatGptLogin(account, fresh: fresh)
            if answer.signedIn == true && !fresh {
                await loadSettings()
                await enableChatGptProvider()
                providers = []
                return
            }
            chatGptLogin = answer
            pollChatGpt(account)
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func cancelChatGptSignIn() {
        chatGptPoll?.cancel()
        chatGptPoll = nil
        chatGptLogin = nil
    }

    func signOutChatGpt(accountId: String? = nil) async {
        cancelChatGptSignIn()
        guard await write({ try await MiloApi.chatGptLogout($0, accountId: accountId) }) else { return }
        providers = []
        await loadSettings()
    }

    func addProviderAccount(providerId: String, label: String, apiKey: String) async -> Bool {
        let trimmedKey = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedKey.isEmpty else { return false }
        let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveLabel = trimmedLabel.isEmpty ? "Default" : trimmedLabel
        guard await write({ try await MiloApi.addProviderAccount($0, providerId: providerId, label: effectiveLabel, apiKey: trimmedKey) }) else {
            return false
        }
        providers = []
        await loadSettings()
        return true
    }

    func switchProviderAccount(providerId: String, accountId: String) async {
        guard await write({ try await MiloApi.switchProviderAccount($0, providerId: providerId, accountId: accountId) }) else { return }
        providers = []
        await loadSettings()
    }

    func removeProviderAccount(providerId: String, accountId: String) async {
        guard await write({ try await MiloApi.removeProviderAccount($0, providerId: providerId, accountId: accountId) }) else { return }
        providers = []
        await loadSettings()
    }

    /**
     Writes the `chatgpt` provider entry into the config, keeping every entry
     already there. The daemon's own status read does this too on a current
     build; doing it here is what lets a phone whose daemon predates that change
     use the grant without waiting for a restart.
     */
    private func enableChatGptProvider() async {
        guard let account, !providerEntries.isEmpty, providerEntries["chatgpt"] == nil else { return }
        var entries = providerEntries
        entries["chatgpt"] = SettingsOverview.ProviderConfig(
            name: "ChatGPT (Codex)",
            baseURL: "https://chatgpt.com/backend-api/codex",
            wire: "responses",
            keyless: nil,
            keyEnv: nil,
            oauth: "chatgpt"
        )
        do {
            try await MiloApi.saveConfig(account, ["providers": entries.mapValues(\.patch)])
            providerEntries = entries
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func pollChatGpt(_ account: Account) {
        chatGptPoll?.cancel()
        chatGptPoll = Task { [weak self] in
            guard let self else { return }
            // Fifteen minutes, the life of the code, read every two seconds.
            for _ in 0..<450 {
                try? await Task.sleep(for: .seconds(2))
                if Task.isCancelled { return }
                do {
                    let status = try await MiloApi.chatGptStatus(account)
                    self.chatGpt = status
                    if status.signedIn == true && status.loginPending != true {
                        self.chatGptLogin = nil
                        // A daemon that predates the auto-add does not write the
                        // provider entry; this install writes it here instead, so
                        // the next picker opens with ChatGPT in the list.
                        await self.enableChatGptProvider()
                        await self.loadSettings()
                        self.providers = []
                        return
                    }
                } catch {
                    // A status read that fails is not the sign-in failing.
                }
            }
            self.chatGptLogin = nil
            self.settingsError = "The ChatGPT sign-in timed out. Try again."
        }
    }

    @discardableResult
    func setGateway(_ name: String, enabled: Bool, allowlist: [String]) async -> Bool {
        let current = gateways[name] ?? GatewaySettings()
        let next = GatewaySettings(enabled: enabled, allowlist: allowlist)
        var section: [String: Any] = [:]
        if next.enabled != current.enabled { section["enabled"] = next.enabled }
        if next.allowlist != current.allowlist { section["allowlist"] = next.allowlist }
        guard !section.isEmpty else { return true }
        guard await write({ try await MiloApi.saveConfig($0, ["gateways": [name: section]]) }) else { return false }
        gateways[name] = next
        await loadSettings()
        return true
    }

    func setWebEnabled(_ value: Bool) async {
        guard value != web.enabled else { return }
        guard await write({ try await MiloApi.saveConfig($0, ["web": ["enabled": value]]) }) else { return }
        web.enabled = value
    }

    func setWebHost(_ value: String) async {
        let host = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard host != web.host else { return }
        guard await write({ try await MiloApi.saveConfig($0, ["web": ["host": host]]) }) else { return }
        web.host = host
    }

    func setWebPort(_ value: Int) async {
        guard value != web.port else { return }
        guard await write({ try await MiloApi.saveConfig($0, ["web": ["port": value]]) }) else { return }
        web.port = value
    }

    /// A change to how the transcript is kept. Only the fields that moved travel, so a
    /// second control writing before this one has landed cannot overwrite it with a
    /// stale copy of the section.
    func setTranscript(_ change: (inout SessionsSettings) -> Void) async {
        let current = transcript
        var next = current
        change(&next)
        var section: [String: Any] = [:]
        if next.compactAt != current.compactAt { section["compactAt"] = next.compactAt }
        if next.contextWindow != current.contextWindow { section["contextWindow"] = next.contextWindow.map { $0 as Any } ?? NSNull() }
        if next.maxInputTokens != current.maxInputTokens { section["maxInputTokens"] = next.maxInputTokens }
        if next.keepTurns != current.keepTurns { section["keepTurns"] = next.keepTurns }
        if next.compaction != current.compaction { section["compaction"] = next.compaction }
        if next.maxSessions != current.maxSessions { section["maxSessions"] = next.maxSessions }
        if next.generateTitles != current.generateTitles { section["generateTitles"] = next.generateTitles }
        if next.titleModel != current.titleModel { section["titleModel"] = next.titleModel.map { $0 as Any } ?? NSNull() }
        guard !section.isEmpty else { return }
        guard await write({ try await MiloApi.saveConfig($0, ["sessions": section]) }) else { return }
        transcript = next
    }

    /// The policy over every tool. The mode travels as its own field, and the mirror only
    /// moves once the daemon has taken the change.
    func setPermissions(_ change: (inout PermissionsSettings) -> Void) async {
        let current = permissions
        var next = current
        change(&next)
        var section: [String: Any] = [:]
        if next.mode != current.mode { section["mode"] = next.mode }
        if next.allow != current.allow { section["allow"] = next.allow }
        if next.deny != current.deny { section["deny"] = next.deny }
        if next.jevThreshold != current.jevThreshold { section["jevThreshold"] = next.jevThreshold }
        guard !section.isEmpty else { return }
        guard await write({ try await MiloApi.saveConfig($0, ["permissions": section]) }) else { return }
        permissions = next
        permissionMode = next.mode
        if section["mode"] != nil { await loadSettings() }
    }

    /// The decision model a review is asked of. An empty field clears the key, so the
    /// backend's own default applies again.
    func setClassifier(_ change: (inout ClassifierSettings) -> Void) async {
        let current = classifier
        var next = current
        change(&next)
        var section: [String: Any] = [:]
        if next.backend != current.backend { section["backend"] = next.backend }
        if next.model != current.model { section["model"] = next.model.map { $0 as Any } ?? NSNull() }
        if next.url != current.url { section["url"] = next.url.map { $0 as Any } ?? NSNull() }
        guard !section.isEmpty else { return }
        guard await write({ try await MiloApi.saveConfig($0, ["classifier": section]) }) else { return }
        classifier = next
        await loadSettings()
    }

    func setMemoryRecallLimit(_ value: Int?) async {
        let payload: Any = value ?? NSNull()
        guard await write({ try await MiloApi.saveConfig($0, ["memory": ["recallLimit": payload]]) })
        else { return }
        memoryRecallLimit = value
    }

    func setMemoryDerive(_ value: Bool) async {
        guard await write({ try await MiloApi.saveConfig($0, ["memory": ["derive": value]]) })
        else { return }
        memoryDerive = value
    }

    func setMemoryEmbeddingOpenRouter() async {
        guard await write({ try await MiloApi.saveConfig($0, ["memory": ["embedding": ["provider": "openrouter"]]]) })
        else { return }
        memoryEmbedding = SettingsOverview.Embedding(provider: "openrouter", model: nil, url: nil)
        await loadSettings()
    }

    func clearMemoryEmbedding() async {
        guard await write({ try await MiloApi.saveConfig($0, ["memory": ["embedding": NSNull()]]) })
        else { return }
        memoryEmbedding = nil
        await loadSettings()
    }

    func loadMemoryNotes(query: String = "", offset: Int = 0) async {
        guard let account else { return }
        let daemon = account.display
        memoryNotesRequest += 1
        let request = memoryNotesRequest
        do {
            let page = try await MiloApi.memoryNotes(account, query: query, offset: offset)
            guard request == memoryNotesRequest, self.account?.display == daemon else { return }
            memoryNotes = page.notes
            memoryNotesMore = page.hasMore
        } catch is CancellationError {
            return
        } catch {
            guard request == memoryNotesRequest, self.account?.display == daemon else { return }
            if consumeConnectionError(error) {
                settingsError = nil
            } else {
                settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }

    func forgetMemoryNote(_ id: String) async {
        guard await write({ try await MiloApi.forgetNote($0, id: id) }) else { return }
        memoryNotes?.removeAll { $0.id == id }
        await loadSettings()
    }

    func updateMemoryNote(_ id: String, text: String) async -> Bool {
        await write({ try await MiloApi.updateNote($0, id: id, text: text) })
    }

    func setSearchProvider(_ value: String) async {
        let payload: Any = value == "off" ? NSNull() : ["provider": value]
        guard await write({ try await MiloApi.saveConfig($0, ["search": payload]) })
        else { return }
        searchProvider = value
        await loadSettings()
    }

    func setGoogleEnabled(_ value: Bool) async {
        guard await write({ try await MiloApi.saveConfig($0, ["google": ["enabled": value]]) })
        else { return }
        googleEnabled = value
        await loadSettings()
    }

    func setBrowserEnabled(_ value: Bool) async {
        guard await write({ try await MiloApi.saveConfig($0, ["browser": ["enabled": value]]) })
        else { return }
        browserEnabled = value
    }

    func setBrowserEngine(_ value: String) async {
        let next = value == "blood" ? "blood" : "chromium"
        guard await write({ try await MiloApi.saveConfig($0, ["browser": ["engine": next]]) })
        else { return }
        browserEngine = next
    }

    func setComputerEnabled(_ value: Bool) async {
        guard await write({ try await MiloApi.saveConfig($0, ["computer": ["enabled": value]]) })
        else { return }
        computerEnabled = value
    }

    func checkComputerStatus() async {
        guard let account else { return }
        do {
            computerStatus = try await MiloApi.computerStatus(account)
            settingsError = nil
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func setBrowserHeadless(_ value: Bool) async {
        guard await write({ try await MiloApi.saveConfig($0, ["browser": ["headless": value]]) })
        else { return }
        browserHeadless = value
    }

    func setBrowserChromePath(_ value: String?) async {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let next: String? = trimmed.isEmpty ? nil : trimmed
        let payload: Any = next ?? NSNull()
        guard await write({ try await MiloApi.saveConfig($0, ["browser": ["chromePath": payload]]) })
        else { return }
        browserChromePath = next
    }

    func setBrowserProfileDir(_ value: String?) async {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let next: String? = trimmed.isEmpty ? nil : trimmed
        let payload: Any = next ?? NSNull()
        guard await write({ try await MiloApi.saveConfig($0, ["browser": ["profileDir": payload]]) })
        else { return }
        browserProfileDir = next
    }

    func setBrowserCdpUrl(_ value: String?) async {
        let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let next: String? = trimmed.isEmpty ? nil : trimmed
        let payload: Any = next ?? NSNull()
        guard await write({ try await MiloApi.saveConfig($0, ["browser": ["cdpUrl": payload]]) })
        else { return }
        browserCdpUrl = next
    }

    func setBrowserKeepSnapshots(_ value: Int) async {
        let clamped = max(0, value)
        guard await write({ try await MiloApi.saveConfig($0, ["browser": ["keepSnapshots": clamped]]) })
        else { return }
        browserKeepSnapshots = clamped
    }

    func findBrowsers() async {
        guard let account else { return }
        settingsError = nil
        do {
            detectedBrowsers = try await MiloApi.browsers(account)
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func findProfiles() async {
        guard let account else { return }
        settingsError = nil
        do {
            detectedProfiles = try await MiloApi.profiles(account)
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func reloadMcp() async {
        guard let account else { return }
        settingsError = nil
        do {
            mcpReport = try await MiloApi.mcpReload(account)
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func toggleMcpServer(_ name: String, enabled: Bool) async {
        guard let account else { return }
        settingsError = nil
        do {
            mcpReport = try await MiloApi.mcpToggle(account, name: name, enabled: enabled)
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    func loadPopularSkills() async {
        guard let account, popularSkillsLoadedForDaemon != account.display, !popularSkillsLoading else { return }
        let daemon = account.display
        popularSkillsRequest += 1
        let request = popularSkillsRequest
        popularSkillsLoading = true
        defer { if request == popularSkillsRequest { popularSkillsLoading = false } }
        if let list = try? await MiloApi.popularSkills(account) {
            guard request == popularSkillsRequest, self.account?.display == daemon else { return }
            popularSkills = list
            popularSkillsLoadedForDaemon = daemon
        }
    }

    func clearSkillChoices() {
        skillChoices = nil
    }

    func skillDetail(name: String, source: String? = nil) async throws -> SkillDetail {
        guard let account else { throw ApiError.refused("Not connected to a daemon.") }
        return try await MiloApi.skillDetail(account, name: name, source: source)
    }

    func installSkill(source: String, skill: String? = nil) async -> Bool {
        guard let account else { return false }
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        settingsError = nil
        do {
            let outcome = try await MiloApi.installSkill(account, source: trimmed, skill: skill)
            if let choices = outcome.needChoice, !choices.isEmpty {
                skillChoices = choices
                return false
            }
            skillChoices = nil
            await loadSettings()
            return true
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return false
        }
    }

    func removeSkill(_ name: String) async {
        guard await write({ try await MiloApi.removeSkill($0, name: name) }) else { return }
        installedSkills.removeAll { $0.name == name }
        await loadSettings()
    }

    func dismissSetupJob() {
        setupJob = nil
    }

    func runSetupJob(kind: String, extra: [String: String] = [:]) async {
        guard let account else { return }
        settingsError = nil
        do {
            let jobId = try await MiloApi.startJob(account, kind: kind, extra: extra)
            while !Task.isCancelled {
                let status = try await MiloApi.jobStatus(account, id: jobId)
                setupJob = status
                if status.status != "running" {
                    if status.status == "done" {
                        await loadSettings()
                    }
                    break
                }
                try? await Task.sleep(for: .milliseconds(450))
            }
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    /**
     Every settings write lands the same way, and says whether the daemon agreed.
     A refusal is shown rather than swallowed, and the caller takes the value only
     on a `true` — a control that reads as moved when the write failed would be
     the screen lying about what is configured.
     */
    private func write(_ change: (Account) async throws -> Void) async -> Bool {
        guard let account else { return false }
        settingsError = nil
        do {
            try await change(account)
            return true
        } catch {
            settingsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return false
        }
    }

    // MARK: - The phone's own notice

    /**
     The reply, said on the phone when the person is not looking at the chat. Only where
     there are words to read: a banner that says Milo replied and carries nothing would not
     be the thing it names. Nothing is raised while the chat is on screen — the words are
     already in front of them. It names the session the answer is in, so a tap opens onto
     that answer rather than the fresh session this app otherwise starts on.
     */
    private func announceReply(_ words: String, session: String) async {
        guard notifications.replyNoticeOn else { return }
        guard UIApplication.shared.applicationState != .active else { return }
        await notifications.notifyReply(words, session: session)
    }

    /**
     The stretch of time iOS gives an app that has left the screen, held open while a turn
     is running so its answer can still arrive and be said: without it the app is suspended
     within seconds of leaving, the socket goes with it, and the notice could never be
     raised at all. Held for that and nothing else, so it is let go the moment the turn
     ends or the app is in front again, and the system takes it back itself.

     This is the floor rather than the whole of it: a turn that came from the person's own
     send carries a continued task, which the system can keep alive for minutes
     (`ContinuedTurn`), and one of those in hand is what this plain hold would only be a
     shorter version of.
     */
    private var backgroundHold: UIBackgroundTaskIdentifier = .invalid

    /// Frames held while the app is off screen or during a wake/reconnect burst so
    /// SwiftUI does not animate through every queued tool call and text delta one by one.
    private var pendingFrames: [ServerFrame] = []
    private var frameFlushTask: Task<Void, Never>?
    private var coalesceFramesUntil: Date?
    private var batchingFrames = false

    /// The app left the screen.
    func enteredBackground() {
        guard notifications.replyNoticeOn, busy, !continuedTurn.holds, backgroundHold == .invalid
        else { return }
        backgroundHold = UIApplication.shared.beginBackgroundTask(withName: "reply notice") { [weak self] in
            // Let go right here, and not on a task of its own: the system calls this handler
            // synchronously on the main thread — it blocks the app's suspension for exactly
            // this moment — and a hold still open when it returns is one the app is
            // terminated for.
            MainActor.assumeIsolated { self?.releaseBackgroundHold() }
        }
    }

    /// The app is in front again: whatever the hold was kept for is on the screen now.
    func becameActive() {
        flushPendingFrames()
        armFrameCoalescing(for: 0.35)
        releaseBackgroundHold()
        // The system's own device is the *background*, and a person standing in the app is
        // exactly when it takes its task back. Letting go here means that happens on the
        // app's own terms — reported as complete — rather than being surprised by a
        // cancellation, and the interface it draws goes away with it.
        continuedTurn.end()
        if threadOnScreen, !sessionId.isEmpty {
            Task { await markSeen(sessionId) }
        }
    }

    private func releaseBackgroundHold() {
        guard backgroundHold != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundHold)
        backgroundHold = .invalid
    }

    // MARK: - Frames

    /**
     One row of a session's history, as this app draws it. Read in one place, because the
     handshake and the `history` pieces a long session arrives in must draw the same row —
     two readings would be two answers to the same question.
     */
    private func row(_ wire: WireMessage) -> Message {
        Message(
            isUser: wire.role == "user",
            parts: wire.parts,
            attachments: wire.attachments ?? [],
            streaming: false,
            // The turn's own wait, read back with the words: a session opened
            // later says how long it thought, the same line a live one drew.
            thought: wire.thoughtMs.map { $0 / 1000 },
            raw: wire.raw,
            rawNoOutput: wire.rawNoOutput,
            sources: wire.sources,
            // A routine's delivery reads back as the card it arrived as.
            routine: wire.routine,
            bot: wire.bot,
            error: wire.error
        )
    }

    private func received(_ frame: ServerFrame) {
        if UIApplication.shared.applicationState != .active {
            if Self.isCoalescible(frame) {
                continuedTurn.advance()
                enqueuePendingFrame(frame)
                return
            }
        } else if let until = coalesceFramesUntil, Date() < until, Self.isCoalescible(frame) {
            enqueuePendingFrame(frame)
            schedulePendingFrameFlush()
            return
        }
        flushPendingFrames()
        process(frame)
        if case .ready(let ready) = frame, ready.activeTurn != nil {
            armFrameCoalescing(for: 0.35)
        }
    }

    private func process(_ frame: ServerFrame) {
        switch frame {
        case .sendResult: break // The client resolves confirmations before dispatch.
        case .ready(let ready):
            backendRuntime = ready.runtime
            if let chatId = account?.chatId {
                let temporary = "chat:\(chatId)"
                deliveries = deliveries.map { item in
                    item.session == temporary ? PendingDelivery(id: item.id, session: ready.sessionId, text: item.text, files: item.files, detail: item.detail) : item
                }
                saveDeliveries()
            }
            let keptThread = threadKept
            let waitingForFirstSend = reopening && !keptThread && owed != nil && ready.messages.isEmpty && !messages.isEmpty
            threadKept = false
            reopening = false
            switchingSession = false
            sessionProject = ready.project
            sessionBot = ready.bot
            turnSawBotStart = false
            justSteeredText = nil
            planMode = ready.plan ?? false
            // A reload joins the plan where it stands; a new proposal is what earns approval.
            planProposed = false
            followUps = ready.activeTurn == nil ? (ready.followUps ?? []) : []
            if !waitingForFirstSend, (!messages.isEmpty || !ready.messages.isEmpty || deliveries.contains(where: { $0.session == ready.sessionId })) {
                // The whole session, so a reconnect replaces rather than grows it.
                let held = messages
                messages = ready.messages.map(row)
                for delivery in deliveries where delivery.session == ready.sessionId {
                    if let pending = held.first(where: { $0.deliveryId == delivery.id }) {
                        messages.append(pending)
                        continue
                    }
                    let text = [delivery.text, delivery.files.isEmpty ? "" : "Attached: \(delivery.files.joined(separator: ", "))"].filter { !$0.isEmpty }.joined(separator: "\n")
                    var pending = Message(isUser: true, parts: [.text(text)], attachments: [], streaming: false)
                    pending.deliveryId = delivery.id
                    let detail = delivery.detail == "Sending…" || delivery.detail == "Queued"
                        ? "Delivery is uncertain. Check the session before sending again."
                        : delivery.detail
                    pending.status = detail + (delivery.files.isEmpty ? "" : " Attachments must be selected again.")
                    messages.append(pending)
                }
                // The words kept from the session being left give way to these ones as one
                // move: the screen cross-fades the two, so a session opened from the drawer
                // lands rather than appearing whole under the card.
                if keptThread {
                    withAnimation(.smooth(duration: 0.3)) { threadHandover += 1 }
                }
            }
            modelName = ready.model
            providerId = ready.provider
            // How hard the running model thinks, when this session was opened with one:
            // the handshake says so, so the composer's own control is on the right line
            // before the settings screen has ever been read.
            if let running = ready.effort { effort = running }
            // And how the thought is drawn, from the same handshake: the display setting is
            // the install's, so a thought opens folded as it says without the settings screen
            // ever being read — which is where this was left at its own default.
            thinking = ready.thinking
            sessionId = ready.sessionId
            if threadOnScreen, UIApplication.shared.applicationState == .active {
                Task { await markSeen(ready.sessionId) }
            }
            let preserved = preservedNoteOnNextReady
            preservedNoteOnNextReady = nil
            if preserved == nil || note != preserved {
                note = nil
            }
            pending = nil
            queued = 0
            // The jobs running when this screen opened: the strip is drawn from the
            // handshake rather than waiting for the next change to reach it.
            jobs = ready.jobs ?? []
            commands = ready.commands ?? []
            // The panel this conversation was left showing, if it was: the handshake hands
            // the tabs back, and whether they are covered comes from the preference. A
            // reload therefore brings a panel back the way it was left, never opening one
            // nobody asked for — the browser's own rule, for the browser's own reason.
            panel = ready.panel
            began = false
            // A turn still being written when this screen opened: its `turn-start`
            // arrived before the app was listening, so the row it is writing into is
            // opened here and the events still to come land in it. No thought time is
            // claimed — this app watched none of that thinking.
            if ready.activeTurn != nil {
                messages.append(Message(isUser: false, parts: [], attachments: [], streaming: true, thought: nil, waitPhase: .waitingResponse))
            }
            // The words a fork or an early send owes go out now that the socket is ready,
            // with the names of whatever files it carried.
            if let owed, owedSessionId == nil || owedSessionId == ready.sessionId {
                let intent = owedIntent
                let uploads = owedUploads
                let mentions = owedMentions
                clearOwed()
                // The bubble is already on screen when this screen holds the thread, and
                // also when the files waited here with the ids they had already earned — a
                // file cannot be picked a second time, so the words go out on the bubble
                // rather than being sent again as a copy.
                if waitingForFirstSend || !uploads.isEmpty {
                    if owed.hasPrefix("/") && uploads.isEmpty {
                        if !client.send(.command(text: owed)) { unsent() }
                    } else {
                        busy = true
                        if !client.send(.send(text: owed, intent: intent, uploadIds: uploads, mentions: mentions)) { unsent() }
                    }
                } else {
                    send(owed, intent: intent, mentions: mentions)
                }
            }
            // The routines are read at connect, so the reminders are scheduled from what
            // is actually there before the screen is ever opened.
            Task {
                await refreshRoutines()
                await refreshCrewBots()
            }
        case .history(let chunk):
            // The rest of a session too long for the handshake, whole rows in the order
            // they happened — above a turn that is still running, so the turn keeps the end
            // of the thread where it is being written.
            let rows = chunk.map(row)
            if let last = messages.last, last.waitPhase != nil {
                messages.insert(contentsOf: rows, at: messages.count - 1)
            } else {
                messages.append(contentsOf: rows)
            }
        case .turnStart(_, _, _, let requestId):
            if let requestId { updateDelivery(requestId, detail: nil) }
            busy = true
            followUps = []
            began = false
            turnSawBotStart = false
            justSteeredText = nil
            let row = Message(isUser: false, parts: [], attachments: [], streaming: true, thought: nil, waitPhase: .waitingResponse)
            if batchingFrames {
                messages.append(row)
            } else {
                withAnimation(SettlesIn.motion) {
                    messages.append(row)
                }
            }
        case .event(_, let event, let says):
            apply(event, says: says)
        case .permission(let id, let request, let expiresAt):
            pending = (id, request, expiresAt)
        case .permissionResult(let id, _):
            if pending?.id == id { pending = nil }
        case .turnEnd(_, let status, let raw, let rawNoOutput, let sources, let says, let attachments):
            busy = false
            justSteeredText = nil
            // A plan turn has something to approve only when it actually put words on
            // the screen: a turn that ended in tool calls alone proposed nothing.
            if planMode, messages.last(where: { !$0.isUser })?.parts.contains(where: {
                if case .text(let text) = $0 {
                    return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                }
                return false
            }) == true {
                planProposed = true
            }
            answerEnded += 1
            // The answer is read only if the thread is what the screen shows, with the app
            // in front. A reply that landed after the person left the chat is exactly what
            // the unread mark is for — which is why the daemon does not mark a web turn's
            // end on its own.
            if threadOnScreen, UIApplication.shared.applicationState == .active {
                Task { await markSeen(sessionId) }
            }
            // The answer's own words, taken as the turn settles: what the phone says when
            // the chat is not what is on screen.
            var answered: String?
            /// Whether the row already carries the words the daemon gave for the failure.
            var saidWhy = false
            if let index = messages.lastIndex(where: { $0.streaming }) {
                messages[index].streaming = false
                if messages[index].waitPhase == .thinking {
                    AppModel.invalidateDuration(&messages[index], nextPhase: nil)
                } else {
                    messages[index].waitPhase = nil
                }
                messages[index].thought = AppModel.finalizedThought(messages[index])
                // A call left marked running never heard back from; the line stops
                // saying it is underway rather than guessing how it went.
                messages[index].parts = AppModel.settled(messages[index].parts)
                if let raw { messages[index].raw = raw }
                if let rawNoOutput { messages[index].rawNoOutput = rawNoOutput }
                if let sources { messages[index].sources = sources }
                if let says { messages[index].status = says }
                if let attachments, !attachments.isEmpty {
                    AppModel.appendUniqueAttachments(attachments, to: &messages[index])
                }
                saidWhy = messages[index].status != nil
                answered = messages[index].prose
            }
            // The row keeps the provider's reason; a generic toast over it would be
            // the screen saying less than the message behind it.
            if status == "error", !saidWhy, messages.last?.error == nil { note = Note("That turn ended in an error.") }
            // Whatever the phone was kept awake for is over. The holds are let go here —
            // after the notice, where there is one to hand over — because the app is
            // suspended soon after they end, and a post still in flight when that happens
            // is a banner nobody ever sees.
            let said = answered.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            let answeredIn = sessionId
            Task {
                if let said, !said.isEmpty { await announceReply(said, session: answeredIn) }
                releaseBackgroundHold()
                continuedTurn.end()
            }
        case .commandResult(let result):
            if let nextSessionId = result.sessionId, nextSessionId != sessionId {
                sessionId = nextSessionId
                sessionBot = result.bot
            }
            // The reply as prose, preferring the markdown the daemon rendered beside the
            // plain words — the same choice the browser makes.
            let parts: [WirePart] = [.text(result.markdown ?? result.reply)]
            // A reply that names the message it answers takes that message's place: the
            // `/sessions` pagination redraws one bubble rather than stacking a new one
            // under it. The id is this app's own — see `act` — echoed back by the daemon.
            if let messageId = result.messageId,
               let index = messages.firstIndex(where: { $0.id.uuidString == messageId }) {
                messages[index].parts = parts
                messages[index].attachments = AppModel.uniqueAttachments(result.attachments ?? [])
                messages[index].actions = result.actions
                messages[index].cards = result.cards
                messages[index].routine = result.routine
            } else if result.reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                      (result.markdown ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                      result.actions == nil,
                      result.cards == nil,
                      result.routine == nil,
                      let attachments = result.attachments,
                      !attachments.isEmpty,
                      let lastIndex = messages.indices.last,
                      !messages[lastIndex].isUser {
                // Attach media-only delivery frames only to the immediately preceding
                // assistant message so they render inside that turn above its toolbar
                // without ever attaching across a newer user message.
                AppModel.appendUniqueAttachments(attachments, to: &messages[lastIndex])
            } else {
                messages.append(
                    Message(
                        isUser: false,
                        parts: parts,
                        attachments: AppModel.uniqueAttachments(result.attachments ?? []),
                        streaming: false,
                        thought: nil,
                        actions: result.actions,
                        cards: result.cards,
                        routine: result.routine
                    )
                )
            }
            // A delivery lands in the chat that is open — a routine's answer, a
            // finished job's notice — and it is in front of the person only while that
            // chat is the screen showing.
            let seen = result.sessionId ?? sessionId
            if threadOnScreen, UIApplication.shared.applicationState == .active {
                Task { await markSeen(seen) }
            }
        case .state(let isBusy, let count):
            busy = isBusy
            queued = count
        case .plan(let on):
            planMode = on
            if !on { planProposed = false }
        case .error(let message):
            note = Note(message)
        case .suggestions(let items):
            ideas = items
        case .followUps(_, let items):
            if !busy {
                withAnimation(.smooth(duration: 0.22)) {
                    followUps = items
                }
            }
        case .paletteState(let sync, let palette):
            applySharedPaletteState(sync: sync, palette: palette)
        case .sessionFolder(let project):
            sessionProject = project
            workMoved += 1
            Task {
                await refreshProjects()
                await refreshSessions()
            }
        case .jobs(let running):
            jobs = running
        case .routinesChanged:
            // The daemon says a routine ran; the list and the reminders are re-read from
            // what it left rather than from the frame, which carries nothing.
            Task { await refreshRoutines() }
        case .crewChanged:
            crewTick += 1
            Task {
                await refreshCrewBots()
                await refreshSessions()
            }
        case .triggersChanged:
            crewTick += 1
            Task { await refreshCrewBots() }
        case .updatesChanged(let summary):
            updateSummary = summary
            updatesTick += 1
        case .sessionsChanged:
            // A session started, stopped, or changed folder anywhere in the install:
            // refresh both recent folders and sessions, and notify open folder inspectors.
            workMoved += 1
            Task {
                await refreshProjects()
                await refreshSessions()
            }
        case .workChanged:
            // A step somewhere may have changed what is on disk, with the turn still
            // running. Only the screens drawing a folder act on it: the rest re-read a
            // signal that is not about them.
            workMoved += 1
        case .panel(let view):
            // The model showed something, so it comes to the front the way it does in the
            // browser: what the surface beside the chat is for is being looked at. A null
            // frame is the panel being taken down, and it leaves the preference alone — the
            // daemon ended the tabs, not the person's own choice about their screen.
            panel = view
            if view != nil { panelOpen = true }
        case .unknown:
            break
        }
    }

    private static func isCoalescible(_ frame: ServerFrame) -> Bool {
        switch frame {
        case .event, .turnStart, .history:
            return true
        default:
            return false
        }
    }

    private func armFrameCoalescing(for seconds: TimeInterval) {
        let target = Date().addingTimeInterval(seconds)
        if let existing = coalesceFramesUntil, existing > target { return }
        coalesceFramesUntil = target
    }

    private func clearPendingFrames() {
        frameFlushTask?.cancel()
        frameFlushTask = nil
        coalesceFramesUntil = nil
        pendingFrames.removeAll(keepingCapacity: true)
    }

    /// Merges adjacent prose deltas inside the pending batch so a long backgrounded
    /// stream collapses into minimal state updates on flush.
    private func enqueuePendingFrame(_ frame: ServerFrame) {
        if case .event(_, .textDelta(let delta), nil) = frame,
           case .event(let prevId, .textDelta(let prevDelta), nil) = pendingFrames.last {
            pendingFrames[pendingFrames.count - 1] = .event(turnId: prevId, event: .textDelta(prevDelta + delta), says: nil)
            return
        }
        if case .event(_, .reasoningDelta(let delta, let replayed), nil) = frame,
           case .event(let prevId, .reasoningDelta(let prevDelta, let prevReplayed), nil) = pendingFrames.last,
           replayed == prevReplayed {
            pendingFrames[pendingFrames.count - 1] = .event(turnId: prevId, event: .reasoningDelta(prevDelta + delta, replayed: replayed), says: nil)
            return
        }
        pendingFrames.append(frame)
    }

    private func schedulePendingFrameFlush() {
        frameFlushTask?.cancel()
        let remaining = max(0, coalesceFramesUntil?.timeIntervalSinceNow ?? 0)
        let delay = min(0.04, remaining)
        if delay <= 0.005 {
            flushPendingFrames()
            return
        }
        frameFlushTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled else { return }
            self?.flushPendingFrames()
        }
    }

    /// Applies all queued frames in one synchronous main-actor pass without per-frame
    /// animations, so returning to the app settles the thread immediately.
    private func flushPendingFrames() {
        frameFlushTask?.cancel()
        frameFlushTask = nil
        guard !pendingFrames.isEmpty else { return }
        let batch = pendingFrames
        pendingFrames.removeAll(keepingCapacity: true)
        batchingFrames = true
        defer { batchingFrames = false }
        for frame in batch {
            process(frame)
        }
    }

    private static func uniqueAttachments(_ attachments: [FrameAttachment]) -> [FrameAttachment] {
        var seen = Set<String>()
        var out: [FrameAttachment] = []
        out.reserveCapacity(attachments.count)
        for attachment in attachments where seen.insert(attachment.id).inserted {
            out.append(attachment)
        }
        return out
    }

    private static func appendUniqueAttachments(_ attachments: [FrameAttachment], to message: inout Message) {
        var seen = Set(message.attachments.map(\.id))
        for attachment in attachments where seen.insert(attachment.id).inserted {
            message.attachments.append(attachment)
        }
    }

    private static func invalidateDuration(_ message: inout Message, nextPhase: WaitPhase?) {
        message.waitPhase = nextPhase
        message.thought = nil
        message.hasUnobservedReasoning = true
    }

    private static func transitionNonThinking(_ message: inout Message, to nextPhase: WaitPhase) {
        if message.waitPhase == .thinking {
            invalidateDuration(&message, nextPhase: nextPhase)
        } else {
            message.waitPhase = nextPhase
        }
    }

    private static func finalizedThought(_ message: Message) -> Double? {
        guard !message.hasUnobservedReasoning, let thought = message.thought, thought >= 1 else { return nil }
        return thought
    }

    private func beganSpeaking() {
        guard !began else { return }
        began = true
        answerBegan += 1
    }

    private func apply(_ event: AgentEvent, says: String?) {
        // Every event is a step, whether or not it draws anything: what keeps the system's
        // hold on the turn is that the work is moving, not what moved.
        continuedTurn.advance()
        switch event {
        case .responseWaiting:
            mutatingLast {
                AppModel.transitionNonThinking(&$0, to: .waitingResponse)
                $0.status = nil
            }
        case .reasoningStart:
            justSteeredText = nil
            beganSpeaking()
            mutatingLast {
                $0.waitPhase = .thinking
                $0.status = nil
            }
        case .reasoningEnd(let ms, let label):
            mutatingLast { message in
                if case .reasoning(let text, nil)? = message.parts.last {
                    message.parts[message.parts.count - 1] = .reasoning(text, label: label ?? "Thought")
                }
                let nextPhase: WaitPhase? = message.waitPhase == .thinking ? .waitingResponse : message.waitPhase
                if let ms, ms >= 0 {
                    message.waitPhase = nextPhase
                    if message.hasUnobservedReasoning {
                        message.thought = nil
                    } else {
                        message.thought = (message.thought ?? 0) + (ms / 1000)
                    }
                } else {
                    AppModel.invalidateDuration(&message, nextPhase: nextPhase)
                }
            }
        case .textDelta(let delta):
            justSteeredText = nil
            beganSpeaking()
            append(delta, reasoning: false)
        case .reasoningDelta(let delta, let replayed):
            justSteeredText = nil
            if !replayed { beganSpeaking() }
            append(delta, reasoning: true, replayed: replayed)
        case .toolStart(_, let name, let text, let input):
            justSteeredText = nil
            beganSpeaking()
            // `text` is the server's own line (name and the one value worth showing),
            // the same the read-back transcript carries; the name alone is the fallback.
            // The call's own line is what says the turn is working from here, so the wait
            // for the model's next output is over until the call comes back.
            mutatingLast { message in
                AppModel.transitionNonThinking(&message, to: .tool)
                message.status = nil
                message.parts.append(.tool(ToolMark(name: name, text: text ?? name, state: "running", input: input)))
            }
            if name == "task" {
                Task {
                    try? await Task.sleep(for: .milliseconds(250))
                    await refreshCrewBots()
                }
            }
        case .toolEnd(let id, let name, let isError, let drawFailure, let result, let change, let preview, let images):
            let targetIndex = messages.lastIndex { message in
                !message.isUser && message.parts.contains { part in
                    if case .tool(let tool) = part { return tool.state == "running" && tool.name == name }
                    return false
                }
            } ?? messages.lastIndex(where: { $0.streaming })
            if let targetIndex {
                var parts = messages[targetIndex].parts
                let index = parts.lastIndex { part in
                    if case .tool(let tool) = part { return tool.state == "running" && tool.name == name }
                    return false
                }
                if let index, case .tool(var tool) = parts[index] {
                    tool.state = isError ? "failed" : "done"
                    // Empty below `full`, where the server withholds it: an empty result draws
                    // nothing, so only a real one is kept.
                    if let result, !result.isEmpty { tool.result = result }
                    if let change, !change.isEmpty { tool.change = change }
                    if let preview {
                        tool.preview = preview
                        tool.callId = id
                    }
                    if let images, !images.isEmpty { tool.images = images }
                    parts[index] = .tool(tool)
                } else if isError && drawFailure {
                    parts.append(.tool(ToolMark(name: name, text: name, state: "failed", preview: preview, callId: id, images: images)))
                }
                messages[targetIndex].parts = parts
            }
            if name == "task" {
                Task { await refreshCrewBots() }
            }
            // The result is in, so wait for the model's next output or reasoning signal.
            mutatingLast { AppModel.transitionNonThinking(&$0, to: .waitingResponse) }
        case .todo(let items):
            beganSpeaking()
            mutateLast { parts in
                let index = parts.lastIndex { part in
                    if case .todo = part { return true }
                    return false
                }
                if let index { parts[index] = .todo(items) } else { parts.append(.todo(items)) }
            }
        case .verification(let text, let ok):
            beganSpeaking()
            mutatingLast { $0.parts.append(.verification(text: text, ok: ok)) }
        case .botStart(let bot):
            if !turnSawBotStart, let index = messages.lastIndex(where: { $0.streaming }) {
                turnSawBotStart = true
                messages[index].bot = bot
                messages[index].waitPhase = .waitingResponse
            } else {
                if let prev = messages.lastIndex(where: { $0.streaming }) {
                    messages[prev].streaming = false
                    messages[prev].waitPhase = nil
                    messages[prev].thought = AppModel.finalizedThought(messages[prev])
                    messages[prev].parts = AppModel.settled(messages[prev].parts)
                }
                turnSawBotStart = true
                began = false
                let row = Message(
                    isUser: false,
                    parts: [],
                    attachments: [],
                    streaming: true,
                    thought: nil,
                    waitPhase: .waitingResponse,
                    bot: bot
                )
                if batchingFrames {
                    messages.append(row)
                } else {
                    withAnimation(SettlesIn.motion) {
                        messages.append(row)
                    }
                }
            }
        case .botEnd(let bot, let status, let error):
            if let index = messages.lastIndex(where: { $0.streaming && $0.bot?.id == bot.id }) {
                if messages[index].waitPhase == .thinking {
                    AppModel.invalidateDuration(&messages[index], nextPhase: nil)
                } else {
                    messages[index].waitPhase = nil
                }
                messages[index].thought = AppModel.finalizedThought(messages[index])
                messages[index].parts = AppModel.settled(messages[index].parts)
                if status == "error", let error {
                    messages[index].error = error
                }
            }
        case .ui(let widget, let draft):
            justSteeredText = nil
            beganSpeaking()
            // A widget arrives many times over as the model writes it: each draft takes
            // the place of the one before it, and the closed block takes the last draft's.
            mutateLast { parts in AppModel.place(widget: widget, draft: draft, in: &parts) }
            if draft {
                mutatingLast {
                    AppModel.transitionNonThinking(&$0, to: .writing)
                    $0.status = nil
                }
            }
        case .usage(let input, let output):
            mutatingLast { $0.tokens = (input, output) }
        // The words a turn's own row shows are the daemon's, arriving with the frame: the
        // phone wrote them itself until its copy of them drifted from the browser's, and a
        // sentence written twice is a sentence that drifts. A step with nothing to say about
        // the row leaves the line that is already there.
        case .waiting:
            mutatingLast {
                AppModel.transitionNonThinking(&$0, to: .waiting)
                if let says { $0.status = says }
            }
        case .compacting:
            mutatingLast {
                AppModel.transitionNonThinking(&$0, to: .compacting)
                if let says { $0.status = says }
            }
        case .jobWaiting:
            mutatingLast {
                AppModel.transitionNonThinking(&$0, to: .waitingJob)
                if let says { $0.status = says }
            }
        case .waited, .compacted, .jobWaited:
            mutatingLast {
                AppModel.transitionNonThinking(&$0, to: .waitingResponse)
                $0.status = nil
            }
        case .steer(let text):
            if justSteeredText == text {
                justSteeredText = nil
                mutatingLast {
                    AppModel.transitionNonThinking(&$0, to: .waitingResponse)
                    $0.status = nil
                }
                return
            }
            justSteeredText = text
            let streamingIndex = messages.lastIndex(where: { $0.streaming })
            let inheritedBot = streamingIndex.flatMap { messages[$0].bot }
            let hasUserAfterStreaming = streamingIndex.map { idx in
                messages[(idx + 1)...].contains(where: { $0.isUser })
            } ?? false
            if let streamingIndex {
                messages[streamingIndex].streaming = false
                if messages[streamingIndex].waitPhase == .thinking {
                    AppModel.invalidateDuration(&messages[streamingIndex], nextPhase: nil)
                } else {
                    messages[streamingIndex].waitPhase = nil
                }
                messages[streamingIndex].thought = AppModel.finalizedThought(messages[streamingIndex])
                messages[streamingIndex].status = nil
            }
            if !hasUserAfterStreaming, !text.isEmpty {
                let userRow = Message(
                    isUser: true,
                    parts: [.text(text)],
                    attachments: [],
                    streaming: false
                )
                if batchingFrames {
                    messages.append(userRow)
                } else {
                    withAnimation(SettlesIn.motion) {
                        messages.append(userRow)
                    }
                }
            }
            let assistantRow = Message(
                isUser: false,
                parts: [],
                attachments: [],
                streaming: true,
                thought: nil,
                waitPhase: .waitingResponse,
                bot: inheritedBot
            )
            if batchingFrames {
                messages.append(assistantRow)
            } else {
                withAnimation(SettlesIn.motion) {
                    messages.append(assistantRow)
                }
            }
        case .rebased:
            if let says { mutatingLast { $0.status = says } }
        case .done:
            mutatingLast {
                if $0.waitPhase == .thinking {
                    AppModel.invalidateDuration(&$0, nextPhase: nil)
                } else {
                    $0.waitPhase = nil
                }
                $0.thought = AppModel.finalizedThought($0)
                if let says { $0.status = says }
            }
        case .aborted:
            mutatingLast {
                if $0.waitPhase == .thinking {
                    AppModel.invalidateDuration(&$0, nextPhase: nil)
                } else {
                    $0.waitPhase = nil
                }
                $0.thought = AppModel.finalizedThought($0)
                if let says { $0.status = says }
                $0.parts = AppModel.settled($0.parts)
            }
        case .error(let message):
            // The turn's own row keeps the reason, not only the toast: a failure that
            // lives for nine seconds and leaves a blank bubble is a failure that looks
            // like nothing happened. The daemon writes the same words down, so a
            // reopened conversation still says it.
            mutatingLast {
                if $0.waitPhase == .thinking {
                    AppModel.invalidateDuration(&$0, nextPhase: nil)
                } else {
                    $0.waitPhase = nil
                }
                $0.thought = AppModel.finalizedThought($0)
                if let says { $0.status = says }
                $0.parts = AppModel.settled($0.parts)
            }
            note = Note(message)
        case .other:
            break
        }
    }

    private func append(_ delta: String, reasoning: Bool, replayed: Bool = false) {
        mutatingLast { message in
            var parts = message.parts
            // Words arriving mean the block being written was not a widget after all — its
            // draft goes, rather than sitting above the words it is not — and they end the
            // wait line's wait.
            if reasoning {
                if replayed {
                    message.thought = nil
                    message.hasUnobservedReasoning = true
                } else {
                    if message.waitPhase != .thinking {
                        AppModel.invalidateDuration(&message, nextPhase: .thinking)
                    }
                    message.status = nil
                }
            } else {
                AppModel.transitionNonThinking(&message, to: .writing)
                message.status = nil
                parts = AppModel.droppingDraft(parts)
            }
            switch (reasoning, parts.last) {
            case (false, .text(let existing)?):
                parts[parts.count - 1] = .text(existing + delta)
            case (true, .reasoning(let existing, nil)?):
                parts[parts.count - 1] = .reasoning(existing + delta)
            case (false, _):
                parts.append(.text(delta))
            case (true, _):
                parts.append(.reasoning(delta))
            }
            message.parts = parts
        }
    }

    private func mutateLast(_ change: (inout [WirePart]) -> Void) {
        guard let index = messages.lastIndex(where: { $0.streaming }) else { return }
        change(&messages[index].parts)
    }

    /// The same, for the pieces a turn keeps outside its parts — its status and its cost.
    private func mutatingLast(_ change: (inout Message) -> Void) {
        guard let index = messages.lastIndex(where: { $0.streaming }) else { return }
        change(&messages[index])
    }

    // MARK: - Widget parts

    /// Where the block being written left its draft: nil when there is none. Only the
    /// last widget matters — an earlier one is a finished block, a widget of its own.
    private static func draftIndex(_ parts: [WirePart]) -> Int? {
        for index in stride(from: parts.count - 1, through: 0, by: -1) {
            if case .ui(_, let draft) = parts[index] { return draft ? index : nil }
        }
        return nil
    }

    /// A draft takes the place of the draft before it; the finished tree takes the place
    /// of the draft it grew out of. Only a block after a finished one is another widget.
    private static func place(widget: GenUi, draft: Bool, in parts: inout [WirePart]) {
        let part = WirePart.ui(widget, draft: draft)
        if let at = draftIndex(parts) {
            parts[at] = part
        } else {
            parts.append(part)
        }
    }

    private static func droppingDraft(_ parts: [WirePart]) -> [WirePart] {
        guard let at = draftIndex(parts) else { return parts }
        var kept = parts
        kept.remove(at: at)
        return kept
    }

    /// A call left marked running when the turn ended — a stop, an error, a dropped
    /// connection — never heard back from. It stops saying it is underway.
    private static func settled(_ parts: [WirePart]) -> [WirePart] {
        parts.map { part in
            guard case .tool(var tool) = part, tool.state == "running" else { return part }
            tool.state = nil
            return .tool(tool)
        }
    }

}

extension AppModel.Message {
    /// The words of a message, everything that is not prose left out — what Copy takes,
    /// and what asking again sends back.
    var prose: String {
        parts
            .compactMap { part in
                if case .text(let text) = part { return text }
                return nil
            }
            .joined(separator: "\n\n")
    }
}
