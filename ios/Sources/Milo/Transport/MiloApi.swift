import Foundation

/// Outcome of fetching an ephemeral Computer Use tool preview.
enum ToolPreviewResult {
    case image(Data)
    case expired
    case unavailable
}

/// What the daemon answers for one action, or the reason it refused.
enum ApiError: LocalizedError {
    case badAddress
    case unreachable(String)
    case refused(String)
    case httpStatus(Int, String?)
    case badAnswer

    var errorDescription: String? {
        switch self {
        case .badAddress: return "The address this device was paired with is not usable."
        case .unreachable(let address): return "Could not reach the daemon at \(address)."
        case .refused(let message): return message
        case .httpStatus(let code, let message):
            return message ?? "The daemon answered \(code)."
        case .badAnswer: return "The daemon answered with something that was not JSON."
        }
    }
}

struct SessionSummary: Codable, Identifiable, Hashable {
    let id: String
    let title: String?
    let createdAt: Double
    let updatedAt: Double
    let messageCount: Int
    let preview: String
    let recap: String?
    /// Whether a turn holds this session right now — anywhere in the install, the
    /// daemon or a terminal. A row draws its running mark from this.
    var running: Bool?
    /// Whether the session moved after the person last looked at it, on any surface.
    /// A row draws its still mark from this; running outranks it.
    var unread: Bool?
    /// The project this session works in, by id. Absent on a session working in the
    /// install's own folder — a screen names the project from the list of them.
    let project: String?
    /// Work placement and short-list visibility come from the daemon's shared rule.
    let work: Bool
    let workInline: Bool
    /// Normalized title, preview and id for the shared session search.
    let searchText: String
    /// The surface that asked for it, when it was not the browser: `spotlight` for the
    /// desktop popup. A row wears it as a mark beside the name.
    let surface: String?
    let botId: String?
    let bot: BotAuthor?

    private enum CodingKeys: String, CodingKey {
        case id, title, createdAt, updatedAt, messageCount, preview, label, recap, running, unread, project, work, workInline, searchText, surface, botId, bot
    }

    /// Read leniently, and only `id` as the one thing it cannot do without: a row
    /// the daemon describes differently costs that row's detail, never the whole
    /// list — an empty drawer would say nothing about why it is empty.
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        title = try container.decodeIfPresent(String.self, forKey: .title)
        recap = try container.decodeIfPresent(String.self, forKey: .recap)
        running = try container.decodeIfPresent(Bool.self, forKey: .running)
        unread = try container.decodeIfPresent(Bool.self, forKey: .unread)
        project = try container.decodeIfPresent(String.self, forKey: .project)
        // Older daemon answers and an offline cache have no shared placement yet. Keep
        // project sessions under Work until the next live answer supplies the decision.
        work = try container.decodeIfPresent(Bool.self, forKey: .work) ?? (project != nil)
        workInline = try container.decodeIfPresent(Bool.self, forKey: .workInline) ?? (project != nil)
        surface = try container.decodeIfPresent(String.self, forKey: .surface)
        botId = try container.decodeIfPresent(String.self, forKey: .botId)
        bot = try container.decodeIfPresent(BotAuthor.self, forKey: .bot)
        preview = try container.decodeIfPresent(String.self, forKey: .preview) ?? ""
        searchText = try container.decodeIfPresent(String.self, forKey: .searchText)
            ?? "\(title ?? "") \(preview) \(id)".lowercased()
        label = try container.decodeIfPresent(String.self, forKey: .label) ?? ""
        messageCount = try container.decodeIfPresent(Int.self, forKey: .messageCount) ?? 0
        createdAt = try container.decodeIfPresent(Double.self, forKey: .createdAt) ?? 0
        updatedAt = try container.decodeIfPresent(Double.self, forKey: .updatedAt) ?? 0
    }

    /// What the row is called, composed by the daemon: the name it was given, the words it
    /// opened with, what it was found to be about, or one word for a session nothing was
    /// said in. Composed there rather than here because the phone's own copy dropped the
    /// recap and fell back on a different word, so one session read under two names.
    let label: String

    /// The row as it reads from the phone's own copy of the list: that copy describes the
    /// session when the daemon last answered, so the mark saying a turn holds it right now
    /// is not carried — a cached row that claimed to be running would be a claim about the
    /// present nobody made.
    var settled: SessionSummary {
        var copy = self
        copy.running = nil
        return copy
    }

    /// The row as it reads once the session is on screen: the unread mark has been
    /// answered, so it comes off here in the same move that tells the daemon.
    var looked: SessionSummary {
        var copy = self
        copy.unread = nil
        return copy
    }
}

/// One thing said in a session, as the card a long press lifts reads it: which side said it,
/// and the words, already cut by the daemon to what a card holds.
struct PeekLine: Decodable {
    /// Which side said it. Read leniently: a side this build does not know is drawn the way
    /// Milo's own words are, which is the plainer of the two.
    let who: String
    let text: String

    var fromPerson: Bool { who == "you" }

    private enum CodingKeys: String, CodingKey { case who, text }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        who = try container.decodeIfPresent(String.self, forKey: .who) ?? ""
        text = try container.decodeIfPresent(String.self, forKey: .text) ?? ""
    }
}

struct ProviderInfo: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
}

struct ModelInfo: Decodable, Identifiable, Hashable {
    let id: String
    let name: String?
    /// How much the model holds, when the catalog says.
    let context: Int?
    /// The short name, projected by the daemon from the one shortening every
    /// surface shares. The phone cannot import the TypeScript, so it reads the
    /// result rather than keeping a copy that would drift.
    let label: String?
    /// The row's second line — context, vision, display name — projected too.
    let note: String?

    /// What the row says, falling back to the id against a daemon that sends no
    /// label at all.
    var title: String { label ?? id }

    /// The friendly display name used by the model picker and settings row.
    var displayTitle: String {
        guard let name = name?.trimmingCharacters(in: .whitespacesAndNewlines),
              !name.isEmpty else {
            return title
        }
        return name.replacingOccurrences(of: "-", with: " ")
    }
}

/// The daemon's `/api` surface. Every call carries this device's token; nothing
/// here needs the install's own.
enum MiloApi {
    static func setSessionFolder(_ account: Account, id: String, path: String?) async throws {
        _ = try await call("session-folder", ["id": id, "path": path.map { $0 as Any } ?? NSNull()], account: account, as: Ack.self)
    }

    static func call<T: Decodable>(
        _ action: String,
        _ body: [String: Any] = [:],
        account: Account,
        as type: T.Type,
        timeout: TimeInterval = 25
    ) async throws -> T {
        guard let url = account.url("/api/\(action)") else { throw ApiError.badAddress }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue("Bearer \(account.token)", forHTTPHeaderField: "authorization")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        request.timeoutInterval = timeout

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: request)
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlError as URLError where urlError.code == .cancelled {
            throw CancellationError()
        } catch {
            throw ApiError.unreachable(account.display)
        }
        guard let http = response as? HTTPURLResponse else { throw ApiError.badAnswer }
        guard http.statusCode == 200 else {
            let message = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
            throw ApiError.httpStatus(http.statusCode, message)
        }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw ApiError.badAnswer
        }
    }

    /**
     One file's bytes, posted to the upload route and named. The same two-step the browser
     makes: the bytes go over HTTP and the id that comes back travels on the socket, on the
     `send` frame. It cannot go through `call`, which always sends a JSON body — here the
     file *is* the body — and the name rides percent-encoded in the header the daemon reads.
     */
    static func upload(_ data: Data, name: String, mimeType: String, account: Account) async throws -> String {
        guard let url = account.url("/upload") else { throw ApiError.badAddress }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("Bearer \(account.token)", forHTTPHeaderField: "authorization")
        request.setValue(mimeType.isEmpty ? "application/octet-stream" : mimeType, forHTTPHeaderField: "content-type")
        // Only what a URL may carry bare: the daemon runs this back through
        // `decodeURIComponent`, and a set that left `&`, `=` or `+` through would hand it
        // something other than the name.
        request.setValue(
            name.addingPercentEncoding(withAllowedCharacters: Self.unreserved),
            forHTTPHeaderField: "x-file-name"
        )
        request.httpBody = data
        // A file is not a settings read: the wait here is the file itself, and a picture
        // over a tailnet takes longer than any call this type makes.
        request.timeoutInterval = 120

        let body: Data
        let response: URLResponse
        do {
            (body, response) = try await URLSession.shared.data(for: request)
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlError as URLError where urlError.code == .cancelled {
            throw CancellationError()
        } catch {
            throw ApiError.refused("Could not reach the daemon at \(account.display).")
        }
        guard let http = response as? HTTPURLResponse else { throw ApiError.badAnswer }
        guard http.statusCode == 200 else {
            let message = (try? JSONDecoder().decode([String: String].self, from: body))?["error"]
            throw ApiError.refused(message ?? "The daemon answered \(http.statusCode).")
        }
        guard let ack = try? JSONDecoder().decode(UploadAck.self, from: body) else { throw ApiError.badAnswer }
        return ack.uploadId
    }

    /// What the upload route answers with: the daemon's own name for the file it took.
    struct UploadAck: Decodable { let uploadId: String }

    /// Authenticated fetch for an ephemeral Computer Use tool preview image.
    static func fetchToolPreview(
        _ account: Account,
        id: String,
        callId: String,
        sessionId: String
    ) async -> ToolPreviewResult {
        guard !id.isEmpty, !callId.isEmpty, !sessionId.isEmpty else { return .unavailable }
        let encodedId = id.addingPercentEncoding(withAllowedCharacters: Self.unreserved) ?? id
        guard let base = account.url("/api/tool-preview/\(encodedId)"),
              var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            return .unavailable
        }
        components.queryItems = [
            URLQueryItem(name: "callId", value: callId),
            URLQueryItem(name: "sessionId", value: sessionId),
        ]
        guard let url = components.url else { return .unavailable }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("Bearer \(account.token)", forHTTPHeaderField: "authorization")
        request.timeoutInterval = 25
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else { return .unavailable }
            if http.statusCode == 410 || http.statusCode == 404 { return .expired }
            guard http.statusCode == 200 else { return .unavailable }
            return .image(data)
        } catch {
            return .unavailable
        }
    }

    /// RFC 3986's unreserved set — the characters a header can carry bare.
    private static let unreserved = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    )

    /// The body an action answers nothing for.
    struct Ack: Decodable {}

    static func sessions(_ account: Account) async throws -> [SessionSummary] {
        try await call("sessions", account: account, as: [SessionSummary].self)
    }

    static func providers(_ account: Account) async throws -> [ProviderInfo] {
        try await call("providers", account: account, as: [ProviderInfo].self)
    }

    static func models(_ account: Account, provider: String) async throws -> [ModelInfo] {
        try await call("models", ["provider": provider], account: account, as: [ModelInfo].self)
    }

    static func crew(_ account: Account) async throws -> [BotAuthor] {
        try await call("crew", account: account, as: [BotAuthor].self)
    }

    private struct SessionCreated: Decodable {
        let id: String
    }

    @discardableResult
    static func newSession(_ account: Account, title: String? = nil, project: String? = nil, plan: Bool = false, botId: String? = nil) async throws -> String {
        var body: [String: Any] = ["chatId": account.chatId]
        if let title { body["title"] = title }
        if let botId { body["botId"] = botId }
        // The folder this session works in. The daemon refuses an id it does not know,
        // which is what keeps a work session from starting in the install's own folder
        // while saying nothing about why.
        if let project { body["project"] = project }
        // A work session started from the project's page may be started planning: the
        // first words are the proposal, and the session must already be in the mode
        // when they arrive.
        if plan { body["plan"] = true }
        let created = try await call("new-session", body, account: account, as: SessionCreated.self)
        return created.id
    }

    static func resumeSession(_ account: Account, id: String) async throws {
        _ = try await call(
            "resume-session",
            ["chatId": account.chatId, "id": id],
            account: account,
            as: Ack.self
        )
    }

    /**
     Cuts the session at a turn: the daemon makes the copy and binds this conversation
     to it, so everything after that point is said afresh from the fork. The session
     it was cut from keeps its place in the drawer — the browser forks into a
     conversation of its own, and this app holds one, so the old one is left behind
     rather than deleted.
     */
    static func forkSession(_ account: Account, id: String, upToTurn: Int) async throws {
        _ = try await call(
            "fork-session",
            ["chatId": account.chatId, "sessionId": id, "upToTurn": upToTurn],
            account: account,
            as: Ack.self
        )
    }

    /// Rewinds the session in place to `upToTurn` so regeneration stays in the same chat.
    static func rewindSession(_ account: Account, id: String, upToTurn: Int) async throws {
        _ = try await call(
            "rewind-session",
            ["chatId": account.chatId, "sessionId": id, "upToTurn": upToTurn],
            account: account,
            as: Ack.self
        )
    }

    static func renameSession(_ account: Account, id: String, title: String) async throws {
        _ = try await call("session-rename", ["id": id, "title": title], account: account, as: Ack.self)
    }

    /// The session is in front of the person: the daemon records the look, so the
    /// unread mark clears here and on every other surface — the watermark is the
    /// install's, not this phone's.
    static func markSessionSeen(_ account: Account, id: String) async throws {
        _ = try await call("session-seen", ["id": id], account: account, as: Ack.self)
    }

    static func deleteSession(_ account: Account, id: String) async throws {
        _ = try await call("session-delete", ["id": id], account: account, as: Ack.self)
    }

    /**
     Where a session left off: the last few things said, oldest first. Read without
     opening it — the card a long press lifts is a look at a session, not a visit, so this
     never moves the chat.
     */
    static func sessionPeek(_ account: Account, id: String) async throws -> [PeekLine] {
        try await call("session-peek", ["id": id], account: account, as: [PeekLine].self)
    }

    /**
     Writes the session out on the machine hosting Milo — the log it was read from,
     as markdown, in the daemon's exports directory — and hands back where it landed.
     Null when there is no log to write, which the daemon says by answering `null`.
     */
    static func exportSession(_ account: Account, id: String) async throws -> ExportedSession? {
        try await call("export", ["id": id, "format": "md", "download": true], account: account, as: ExportedSession?.self)
    }

    struct ExportedSession: Decodable { let name: String; let content: String }

    static func setModel(_ account: Account, model: String) async throws {
        _ = try await call("set-model", ["model": model], account: account, as: Ack.self)
    }

    static func setEffort(_ account: Account, effort: String) async throws {
        _ = try await call("set-effort", ["effort": effort], account: account, as: Ack.self)
    }

    /// Moves the install onto another provider. The daemon resolves it from disk
    /// and answers with the provider it landed on.
    static func setProvider(_ account: Account, provider: String) async throws -> String? {
        struct Switched: Decodable { let provider: String? }
        let result = try await call("set-provider", ["provider": provider], account: account, as: Switched.self)
        return result.provider
    }

    /// Starts a ChatGPT sign-in. The phone always uses the one-time-code flow:
    /// the loopback callback belongs to the machine running the daemon, which a
    /// phone may not be.
    static func chatGptLogin(_ account: Account, fresh: Bool = false) async throws -> SettingsOverview.ChatGptLogin {
        var body: [String: Any] = ["mode": "device"]
        if fresh { body["new"] = true }
        return try await call("chatgpt-login", body, account: account, as: SettingsOverview.ChatGptLogin.self)
    }

    /// Whether the grant landed yet, for the poll the sign-in screen runs.
    static func chatGptStatus(_ account: Account) async throws -> SettingsOverview.ChatGpt {
        try await call("chatgpt-status", account: account, as: SettingsOverview.ChatGpt.self)
    }

    static func chatGptLogout(_ account: Account, accountId: String? = nil) async throws {
        var body: [String: Any] = [:]
        if let accountId, !accountId.isEmpty { body["accountId"] = accountId }
        _ = try await call("chatgpt-logout", body, account: account, as: Ack.self)
    }

    static func addProviderAccount(_ account: Account, providerId: String, label: String, apiKey: String) async throws {
        _ = try await call(
            "provider-account-add",
            ["providerId": providerId, "label": label, "apiKey": apiKey],
            account: account,
            as: Ack.self
        )
    }

    static func switchProviderAccount(_ account: Account, providerId: String, accountId: String) async throws {
        _ = try await call(
            "provider-account-switch",
            ["providerId": providerId, "accountId": accountId],
            account: account,
            as: Ack.self
        )
    }

    static func removeProviderAccount(_ account: Account, providerId: String, accountId: String? = nil) async throws {
        var body: [String: Any] = ["providerId": providerId]
        if let accountId, !accountId.isEmpty { body["accountId"] = accountId }
        _ = try await call("provider-account-remove", body, account: account, as: Ack.self)
    }

    /**
     A patch, not a whole config: the daemon merges it section by section, so only
     what changed travels and the rest of the file — and its comments — is left
     alone.
     */
    static func saveConfig(_ account: Account, _ patch: [String: Any]) async throws {
        _ = try await call("save-config", ["config": patch], account: account, as: Ack.self)
    }

    /// One key, stored on the machine that runs Milo. The phone never keeps it: what
    /// comes back is only whether a value is set, and its mask.
    static func saveSecret(_ account: Account, group: String, id: String, value: String) async throws {
        _ = try await call("save-secret", ["group": group, "id": id, "value": value], account: account, as: Ack.self)
    }

    static func removeSecret(_ account: Account, group: String, id: String) async throws {
        _ = try await call("remove-secret", ["group": group, "id": id], account: account, as: Ack.self)
    }

    static func webToken(_ account: Account) async throws -> SettingsOverview.WebTokenValue {
        try await call("web-token", [:], account: account, as: SettingsOverview.WebTokenValue.self)
    }

    static func saveProvider(
        _ account: Account,
        id: String?,
        name: String,
        baseURL: String,
        wire: String,
        keyless: Bool,
        apiKey: String?
    ) async throws {
        var body: [String: Any] = [
            "name": name,
            "baseURL": baseURL,
            "wire": wire,
            "keyless": keyless,
        ]
        if let id, !id.isEmpty { body["id"] = id }
        if let apiKey, !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            body["apiKey"] = apiKey
        }
        _ = try await call("save-provider", body, account: account, as: Ack.self)
    }

    static func removeProvider(_ account: Account, id: String) async throws {
        _ = try await call("remove-provider", ["id": id], account: account, as: Ack.self)
    }

    /// The settings screen's one read: the config on disk, and what the runtime
    /// is actually running, which is not always the same thing.
    static func overview(_ account: Account) async throws -> SettingsOverview {
        try await call("overview", account: account, as: SettingsOverview.self)
    }

    static func computerStatus(_ account: Account) async throws -> SettingsOverview.ComputerStatus {
        try await call("computer-status", account: account, as: SettingsOverview.ComputerStatus.self)
    }

    // MARK: - Routines

    /// Every routine the install has, as its own screen draws them.
    static func routines(_ account: Account) async throws -> [RoutineSummary] {
        try await call("routines", account: account, as: [RoutineSummary].self)
    }

    /// Fires one now and answers with what it said (or immediately with `runId` when
    /// `async` is true, so the caller can follow the run live).
    static func runRoutine(_ account: Account, id: String, async: Bool = false) async throws -> RoutineRunResult {
        var body: [String: Any] = ["id": id]
        if async { body["async"] = true }
        return try await call("routine-run", body, account: account, as: RoutineRunResult.self)
    }

    static func setRoutineEnabled(_ account: Account, id: String, enabled: Bool) async throws {
        _ = try await call("routine-enable", ["id": id, "enabled": enabled], account: account, as: Ack.self)
    }

    static func updateRoutine(_ account: Account, update: RoutineUpdate) async throws {
        var body: [String: Any] = [
            "id": update.id,
            "name": update.name,
            "icon": update.icon,
            "prompt": update.prompt,
            "silent": update.silent,
            "target": update.target.dictionary,
        ]
        if let every = update.every { body["every"] = every }
        if let at = update.at { body["at"] = at }
        if let days = update.days { body["days"] = days }
        if let dayOfMonth = update.dayOfMonth { body["dayOfMonth"] = dayOfMonth }
        if let month = update.month { body["month"] = month }
        _ = try await call("routine-update", body, account: account, as: Ack.self)
    }

    static func removeRoutine(_ account: Account, id: String) async throws {
        _ = try await call("routine-remove", ["id": id], account: account, as: Ack.self)
    }

    /// What a routine has produced, newest first, a page at a time.
    static func routineRuns(_ account: Account, id: String, offset: Int, limit: Int) async throws -> RoutineRuns {
        try await call("routine-runs", ["id": id, "offset": offset, "limit": limit], account: account, as: RoutineRuns.self)
    }

    /// One run read back whole: the same transcript a conversation draws. Read-only,
    /// so opening a past run never takes the conversation over.
    static func routineTranscript(_ account: Account, id: String) async throws -> [WireMessage] {
        try await call("run-transcript", ["id": id], account: account, as: [WireMessage].self)
    }

    /// Live or finished status of one run: `running: true` with partial messages while
    /// in flight, then the persisted transcript once done.
    static func routineRunStatus(_ account: Account, id: String) async throws -> RoutineRunStatus {
        try await call("run-status", ["id": id], account: account, as: RoutineRunStatus.self)
    }

    /// The most recent runs across every routine, newest first.
    static func routineFeed(_ account: Account) async throws -> [RoutineFeedEntry] {
        try await call("routine-feed", account: account, as: [RoutineFeedEntry].self)
    }

    // MARK: - Task lists

    /// Every task list the install holds, shared across all sessions.
    static func taskLists(_ account: Account) async throws -> [TaskList] {
        try await call("task-lists", account: account, as: [TaskList].self)
    }

    /// One action on the task lists; the daemon answers with the whole set back.
    static func taskListAction(_ account: Account, _ body: [String: String]) async throws -> TaskListActionOutcome {
        try await call("task-list-action", body, account: account, as: TaskListActionOutcome.self)
    }

    // MARK: - Projects

    /// The folders a session may work in, each already told whether its folder is there.
    static func projects(_ account: Account) async throws -> [Project] {
        try await call("projects", account: account, as: [Project].self)
    }

    /// One action on the projects; the daemon answers with the whole list back.
    static func projectAction(_ account: Account, _ body: [String: String]) async throws -> ProjectActionOutcome {
        try await call("project-action", body, account: account, as: ProjectActionOutcome.self)
    }

    /// One level of the daemon's own folders, for the picker a project is chosen with.
    static func browseFolders(_ account: Account, path: String?) async throws -> FolderListing {
        var body: [String: Any] = [:]
        if let path { body["path"] = path }
        return try await call("browse-folders", body, account: account, as: FolderListing.self)
    }

    /// A project's folder as a tree: every file under it, cut and all.
    static func projectTree(_ account: Account, id: String) async throws -> WorkTree {
        try await call("project-tree", ["id": id], account: account, as: WorkTree.self)
    }

    /// A folder made in a project's folder; the daemon answers with the whole tree after it.
    static func projectFolder(_ account: Account, id: String, parent: String, name: String) async throws -> WorkTree {
        try await call("project-folder", ["id": id, "parent": parent, "name": name], account: account, as: WorkTree.self)
    }

    /// A folder made while choosing one, answered with the listing inside it.
    static func createFolder(_ account: Account, parent: String, name: String) async throws -> FolderListing {
        try await call("folder-create", ["parent": parent, "name": name], account: account, as: FolderListing.self)
    }

    /// One page of a project's file, cut where the agent's own reader cuts it.
    static func projectFile(_ account: Account, id: String, path: String, offset: Int? = nil) async throws -> WorkFilePage {
        var body: [String: Any] = ["id": id, "path": path]
        if let offset { body["offset"] = offset }
        return try await call("project-file", body, account: account, as: WorkFilePage.self)
    }

    /// What a project's folder has changed, read from its own repository.
    static func projectDiff(_ account: Account, id: String) async throws -> WorkDiff {
        try await call("project-diff", ["id": id], account: account, as: WorkDiff.self)
    }

    /// Whether a project's folder carries rules of its own, and the words that ask the agent
    /// to write them. The status only: the file's own text is not drawn on a screen.
    static func projectRules(_ account: Account, id: String) async throws -> ProjectRules {
        try await call("project-rules", ["id": id], account: account, as: ProjectRules.self)
    }

    /// Records what a project's folder holds now as its first state, and answers with what
    /// the changes read from then on — empty, because there is now something to compare to.
    static func projectTrack(_ account: Account, id: String) async throws -> WorkDiff {
        try await call("project-track", ["id": id], account: account, as: WorkDiff.self)
    }

    // MARK: - Memory, Tools & Skills

    static func memoryNotes(_ account: Account, query: String, offset: Int) async throws -> MemoryPage {
        try await call("memory-notes", ["query": query, "offset": offset], account: account, as: MemoryPage.self)
    }

    static func updateNote(_ account: Account, id: String, text: String) async throws {
        _ = try await call("update-note", ["id": id, "text": text], account: account, as: Ack.self)
    }

    static func forgetNote(_ account: Account, id: String) async throws {
        _ = try await call("forget-note", ["id": id], account: account, as: Ack.self)
    }

    static func mcpReload(_ account: Account) async throws -> McpReport {
        try await call("mcp-reload", account: account, as: McpReport.self)
    }

    static func mcpToggle(_ account: Account, name: String, enabled: Bool) async throws -> McpReport {
        try await call("mcp-toggle", ["name": name, "enabled": enabled], account: account, as: McpReport.self)
    }

    static func browsers(_ account: Account) async throws -> [DetectedBrowser] {
        try await call("browsers", account: account, as: [DetectedBrowser].self)
    }

    static func profiles(_ account: Account) async throws -> [DetectedProfile] {
        try await call("profiles", account: account, as: [DetectedProfile].self)
    }

    static func popularSkills(_ account: Account) async throws -> [PopularSkill] {
        try await call("popular-skills", account: account, as: [PopularSkill].self)
    }

    static func skillDetail(_ account: Account, name: String, source: String? = nil) async throws -> SkillDetail {
        var body: [String: Any] = ["name": name]
        if let source, !source.isEmpty { body["source"] = source }
        return try await call("skill-detail", body, account: account, as: SkillDetail.self)
    }

    static func installSkill(_ account: Account, source: String, skill: String? = nil) async throws -> SkillInstallOutcome {
        var body: [String: Any] = ["source": source]
        if let skill { body["skill"] = skill }
        return try await call("install-skill", body, account: account, as: SkillInstallOutcome.self)
    }

    static func removeSkill(_ account: Account, name: String) async throws {
        _ = try await call("remove-skill", ["name": name], account: account, as: Ack.self)
    }

    static func startJob(_ account: Account, kind: String, extra: [String: String] = [:]) async throws -> String {
        struct Started: Decodable { let jobId: String }
        var body: [String: Any] = extra
        body["kind"] = kind
        return try await call("job-start", body, account: account, as: Started.self).jobId
    }

    static func jobStatus(_ account: Account, id: String) async throws -> SetupJobStatus {
        try await call("job-status", ["id": id], account: account, as: SetupJobStatus.self)
    }

    static func updateSummary(_ account: Account) async throws -> UpdateBadgeSummary {
        try await call("update-summary", [:], account: account, as: UpdateBadgeSummary.self, timeout: 6)
    }

    static func updateStatus(_ account: Account) async throws -> UpdateOverview {
        try await call("update-status", [:], account: account, as: UpdateOverview.self, timeout: 6)
    }

    static func updateCheck(_ account: Account) async throws -> UpdateCheckResult {
        try await call("update-check", [:], account: account, as: UpdateCheckResult.self, timeout: 35)
    }

    static func setUpdateCheckInterval(_ account: Account, minutes: Int) async throws -> UpdatePreferencesResponse {
        try await call("update-preferences", ["checkIntervalMinutes": minutes], account: account, as: UpdatePreferencesResponse.self)
    }

    static func updateStart(_ account: Account, force: Bool = false) async throws -> UpdateLaunchResponse {
        try await call("update-start", force ? ["force": true] : [:], account: account, as: UpdateLaunchResponse.self)
    }

    static func updateRollback(_ account: Account) async throws -> UpdateLaunchResponse {
        try await call("update-rollback", [:], account: account, as: UpdateLaunchResponse.self)
    }
}

struct SettingsOverview: Decodable {
    /// Whether one key is stored on the install, and the mask the daemon draws for it.
    /// Never the key itself.
    struct SecretState: Decodable, Equatable {
        let set: Bool
        let masked: String?

        private enum CodingKeys: String, CodingKey { case set, masked }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            set = try container.decodeIfPresent(Bool.self, forKey: .set) ?? false
            masked = try container.decodeIfPresent(String.self, forKey: .masked)
        }
    }

    /// The install's keys, grouped as the screen lists them. Audio is the Groq key the
    /// transcription model reads; the daemon files it under the providers.
    struct Auth: Decodable, Equatable {
        let providers: [String: SecretState]
        let audio: [String: SecretState]
        let search: [String: SecretState]
        let gateways: [String: SecretState]

        private enum CodingKeys: String, CodingKey { case providers, audio, search, gateways }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            providers = try container.decodeIfPresent([String: SecretState].self, forKey: .providers) ?? [:]
            audio = try container.decodeIfPresent([String: SecretState].self, forKey: .audio) ?? [:]
            search = try container.decodeIfPresent([String: SecretState].self, forKey: .search) ?? [:]
            gateways = try container.decodeIfPresent([String: SecretState].self, forKey: .gateways) ?? [:]
        }
    }

    /// The ChatGPT (Codex) grant, as the settings screen reports it. No token
    struct ChatGptAccountSummary: Decodable, Equatable, Identifiable {
        let accountId: String
        let email: String?
        let planType: String?
        let planName: String?
        let expiresAt: Double?
        let active: Bool

        var id: String { accountId }
    }

    struct ProviderAccountSummary: Decodable, Equatable, Identifiable {
        let id: String
        let providerId: String
        let kind: String
        let label: String
        let detail: String?
        let active: Bool
        let expiresAt: Double?
    }

    /// ever reaches the phone: the daemon holds it, and this is whether one is
    /// held and who it belongs to.
    struct ChatGpt: Decodable, Equatable {
        let signedIn: Bool?
        let activeAccountId: String?
        let email: String?
        let planType: String?
        let planName: String?
        let expiresAt: Double?
        let accounts: [ChatGptAccountSummary]?
        let codexLogin: Bool?
        let error: String?
        let loginPending: Bool?
    }

    /// What a started sign-in hands the phone: the device page and its one-time
    /// code, or — when a Codex login was already there — the account itself.
    struct ChatGptLogin: Decodable, Equatable {
        let url: String?
        let userCode: String?
        let device: Bool?
        let signedIn: Bool?
        let email: String?
        let planType: String?
    }

    /// A provider the install can be pointed at, with the name its key is listed under.
    struct Preset: Decodable, Identifiable, Hashable {
        let id: String
        let name: String
        /// The sign-in a preset uses instead of a key: `chatgpt` for the Codex subscription.
        let oauth: String?

        private enum CodingKeys: String, CodingKey { case id, name, oauth }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
            name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
            oauth = try container.decodeIfPresent(String.self, forKey: .oauth)
        }
    }

    struct Display: Decodable {
        let tools: String?
        let thinking: String?
        let genui: Bool?
    }

    struct Palette: Decodable {
        let sync: Bool?
        let palette: String?
    }

    struct Permissions: Decodable {
        let mode: String?
        let allow: [String]?
        let deny: [String]?
        let jevThreshold: Double?
        let jevTimeoutMs: Int?
    }

    /// The decision model a review is asked of. Applied on the next start.
    struct Classifier: Decodable {
        let backend: String?
        let model: String?
        let url: String?
    }

    /// One optional chat channel: whether it runs, and who may talk to it.
    struct Gateway: Decodable {
        let enabled: Bool?
        let allowlist: [String]?
    }

    struct Web: Decodable {
        let enabled: Bool?
        let host: String?
        let port: Int?
    }

    /// How the transcript is kept between turns.
    struct Sessions: Decodable {
        let compactAt: Double?
        let contextWindow: Int?
        let maxInputTokens: Int?
        let keepTurns: Int?
        let compaction: Bool?
        let maxSessions: Int?
        let generateTitles: Bool?
        let titleModel: String?
    }

    struct Embedding: Decodable, Equatable {
        let provider: String?
        let model: String?
        let url: String?
    }

    struct Memory: Decodable {
        let recallLimit: Int?
        let derive: Bool?
        let embedding: Embedding?
    }

    struct Search: Decodable {
        let provider: String?
    }

    struct GoogleConfig: Decodable {
        let enabled: Bool?
    }

    struct Browser: Decodable, Equatable {
        let enabled: Bool?
        let engine: String?
        let headless: Bool?
        let chromePath: String?
        let profileDir: String?
        let cdpUrl: String?
        let keepSnapshots: Int?
    }

    /// One provider entry as the config file holds it. Headers never reach the
    /// phone — the daemon strips them — and a save keeps the ones already there.
    struct ProviderConfig: Decodable {
        let name: String?
        let baseURL: String?
        let wire: String?
        let keyless: Bool?
        let keyEnv: String?
        let oauth: String?

        var patch: [String: Any] {
            var out: [String: Any] = [:]
            if let name { out["name"] = name }
            if let baseURL { out["baseURL"] = baseURL }
            if let wire { out["wire"] = wire }
            if let keyless { out["keyless"] = keyless }
            if let keyEnv { out["keyEnv"] = keyEnv }
            if let oauth { out["oauth"] = oauth }
            return out
        }
    }

    struct ComputerConfig: Decodable {
        let enabled: Bool?
    }

    struct ComputerSetupHelp: Decodable, Equatable {
        let label: String
        let state: String
        let prompt: String
    }

    struct ComputerStatus: Decodable, Equatable {
        let available: Bool
        let summary: String
        let reason: String?
        let limitations: [String]
        let hyprlandPluginState: String?
        let setupHelp: ComputerSetupHelp?
    }

    struct Config: Decodable {
        let providers: [String: ProviderConfig]?
        let reasoningEffort: String?
        let display: Display?
        let palette: Palette?
        let permissions: Permissions?
        let classifier: Classifier?
        let memory: Memory?
        let search: Search?
        let google: GoogleConfig?
        let browser: Browser?
        let computer: ComputerConfig?
        let gateways: [String: Gateway]?
        let web: Web?
        let sessions: Sessions?
    }

    /// What the runtime holds now. Set when a chat command or another surface
    /// moved something the file does not know about yet.
    struct Live: Decodable {
        let provider: String?
        let model: String?
        let effort: String?
        let permissionMode: String?
    }

    struct WebToken: Decodable, Equatable {
        let source: String
        let masked: String
    }

    struct WebTokenValue: Decodable, Equatable {
        let token: String
        let source: String
    }

    let config: Config?
    let auth: Auth?
    struct ExtensionGuide: Decodable {
        let profileHelp: String?
        let accessHelp: String?
        let folder: String?
        let missing: String?
        let prerequisite: String?
        struct Step: Decodable {
            let id: String?
            let label: String
            let text: String
        }
        struct Status: Decodable {
            let state: String
            let browser: String?
            let host: String?

            var displayLabel: String {
                switch state {
                case "lent":
                    if let host, !host.isEmpty { return "Active · \(host)" }
                    return "Active"
                case "connected":
                    if let browser, !browser.isEmpty {
                        return "Connected · \(browser == "firefox" ? "Firefox" : "Chromium")"
                    }
                    return "Connected"
                default:
                    return "Disconnected"
                }
            }
        }
        let firefox: String
        let firefoxNote: String?
        let firefoxXpiPath: String?
        let firefoxInstallUrl: String?
        let chromium: String
        let steps: [Step]
        let address: String
        let status: Status?
        let updateVersion: String?
        let installedVersion: String?
        let updateBrowser: String?
        let bundledVersion: String?
    }
    let extensionGuide: ExtensionGuide?
    let updates: UpdateBadgeSummary?
    let webToken: WebToken?
    let presets: [Preset]?
    let chatgpt: ChatGpt?
    let providerAccounts: [String: [ProviderAccountSummary]]?
    let live: Live?
    let skills: [InstalledSkill]?
    let memoryStats: MemoryStats?
    let mcp: McpReport?
    let google: GoogleReport?
    let search: SearchReport?
    let credentials: [CredentialStatus]?
    let computer: ComputerStatus?
    /**
     The values a settings screen may offer, sent by the daemon so a client draws
     what the server accepts. Absent from an older daemon: the screen then offers
     only what is running, never a set of its own invention.
     */
    let options: Options?

    struct SearchProviderOption: Decodable, Equatable, Identifiable {
        let id: String
        let label: String
        let note: String
    }

    struct Options: Decodable {
        let permissionModes: [String]?
        let toolLevels: [String]?
        let thinkingLevels: [String]?
        let efforts: [String]?
        let searchProviders: [String]?
        let searchProviderOptions: [SearchProviderOption]?
        let classifierBackends: [String]?
    }
}

struct MemoryStats: Decodable, Equatable {
    let facts: Int
    let bytes: Int
    let location: String
}

struct MemoryPage: Decodable {
    let notes: [MemoryNote]
    let hasMore: Bool
}

struct MemoryNote: Decodable, Identifiable, Equatable {
    struct Source: Decodable, Equatable { let session: String; let quote: String }
    let id: String
    let text: String
    let createdAt: Double
    let category: String?
    let projectId: String?
    let projectName: String?
    let validUntil: Double?
    let conflictsWith: String?
    let source: Source?

    var annotations: [String] {
        var labels: [String] = []
        if let validUntil {
            labels.append("superseded \(RelativeTime.when(validUntil))")
        }
        if let conflictsWith {
            labels.append("conflicts with \(String(conflictsWith.prefix(8)))")
        }
        if projectId != nil {
            if let projectName, !projectName.isEmpty {
                labels.append("project \(projectName)")
            } else {
                labels.append("project")
            }
        }
        if let category, category != "semantic" {
            labels.append(category)
        }
        return labels
    }
}

struct InstalledSkill: Decodable, Identifiable, Equatable {
    var id: String { name }
    let name: String
    let description: String
    let origin: String?
    let installedAt: String?
}

struct PopularSkill: Decodable, Identifiable, Equatable {
    var id: String { "\(repo)/\(name)" }
    let name: String
    let repo: String
    let source: String?
    let installs: String?
    let description: String?
}

struct SkillDetail: Decodable, Equatable {
    let name: String
    let description: String
    let body: String
    let origin: String?
    let installedAt: String?
}

struct SkillInstallOutcome: Decodable {
    let installed: String?
    let count: Int?
    let needChoice: [String]?
}

struct McpServer: Decodable, Identifiable, Equatable {
    var id: String { name }
    let name: String
    let command: String
    let enabled: Bool
    let state: String
    let tools: Int
    let readOnly: [String]
    let listingAt: Double?
    let era: String?
    let error: String?

    private enum CodingKeys: String, CodingKey {
        case name, command, enabled, state, tools, readOnly, listingAt, era, error
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decode(String.self, forKey: .name)
        command = try container.decodeIfPresent(String.self, forKey: .command) ?? ""
        enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        state = try container.decodeIfPresent(String.self, forKey: .state) ?? "idle"
        tools = try container.decodeIfPresent(Int.self, forKey: .tools) ?? 0
        readOnly = try container.decodeIfPresent([String].self, forKey: .readOnly) ?? []
        listingAt = try container.decodeIfPresent(Double.self, forKey: .listingAt)
        era = try container.decodeIfPresent(String.self, forKey: .era)
        error = try container.decodeIfPresent(String.self, forKey: .error)
    }
}

struct McpReport: Decodable, Equatable {
    let file: String
    let error: String?
    let servers: [McpServer]

    private enum CodingKeys: String, CodingKey { case file, error, servers }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        file = try container.decodeIfPresent(String.self, forKey: .file) ?? ""
        error = try container.decodeIfPresent(String.self, forKey: .error)
        servers = try container.decodeIfPresent([McpServer].self, forKey: .servers) ?? []
    }
}

struct GoogleTier: Decodable, Identifiable, Equatable {
    let id: String
    let label: String
    let description: String
}

struct SearchReport: Decodable, Equatable {
    let kind: String
    let provider: String?
    let env: String?
}

struct CredentialStatus: Decodable, Equatable, Identifiable {
    let id: String
    let area: String
    let label: String
    let provider: String?
    let env: String?
    let state: String
    let reason: String?
    let fix: String?
}

struct GoogleReport: Decodable, Equatable {
    let kind: String
    let email: String?
    let connectedAt: String?
    let enabled: Bool?
    let access: String?
    let tools: [String]
    let writeTools: [String]
    let tiers: [GoogleTier]

    private enum CodingKeys: String, CodingKey {
        case kind, email, connectedAt, enabled, access, tools, writeTools, tiers
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "off"
        email = try container.decodeIfPresent(String.self, forKey: .email)
        connectedAt = try container.decodeIfPresent(String.self, forKey: .connectedAt)
        enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled)
        access = try container.decodeIfPresent(String.self, forKey: .access)
        tools = try container.decodeIfPresent([String].self, forKey: .tools) ?? []
        writeTools = try container.decodeIfPresent([String].self, forKey: .writeTools) ?? []
        tiers = try container.decodeIfPresent([GoogleTier].self, forKey: .tiers) ?? []
    }

    var tier: GoogleTier? {
        guard let access else { return nil }
        return tiers.first { $0.id == access }
    }
}

struct DetectedBrowser: Decodable, Identifiable, Equatable {
    var id: String { path }
    let browserId: String
    let name: String
    let path: String
    let version: String?

    private enum CodingKeys: String, CodingKey {
        case browserId = "id"
        case name, path, version
    }
}

struct DetectedProfile: Decodable, Identifiable, Equatable {
    var id: String { profileDir }
    let browserId: String
    let browserName: String
    let profileDir: String

    private enum CodingKeys: String, CodingKey {
        case browserId = "id"
        case browserName, profileDir
    }
}

struct SetupJobStatus: Decodable, Equatable {
    let id: String
    let kind: String
    let status: String
    let lines: [String]
    let error: String?

    private enum CodingKeys: String, CodingKey { case id, kind, status, lines, error }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? ""
        status = try container.decodeIfPresent(String.self, forKey: .status) ?? "running"
        lines = try container.decodeIfPresent([String].self, forKey: .lines) ?? []
        error = try container.decodeIfPresent(String.self, forKey: .error)
    }
}

/// A scheduled routine, as the Routines screen lists it. Read leniently, like a session
/// row: the daemon's own labels are drawn rather than recomputed here, so a shape this
/// build does not know costs that field, never the list.
struct RoutineWhenSpec: Decodable, Hashable {
    let kind: String
    let minutes: Double?
    let time: String?
    let days: [Int]?
    let dayOfMonth: [Int]?
    let month: [Int]?
}

struct RoutineTargetSpec: Decodable, Hashable, Sendable {
    let gateway: String
    let chatId: String?

    var dictionary: [String: Any] {
        if gateway == "none" { return ["gateway": "none"] }
        return ["gateway": gateway, "chatId": chatId ?? ""]
    }
}

struct RoutineUpdate: Sendable {
    let id: String
    let name: String
    let icon: String
    let prompt: String
    let every: String?
    let at: String?
    let days: [String]?
    let dayOfMonth: [String]?
    let month: [String]?
    let target: RoutineTargetSpec
    let silent: Bool
}

struct RoutineSummary: Decodable, Identifiable, Hashable {
    let id: String
    let name: String?
    let icon: String?
    let prompt: String
    let when: RoutineWhenSpec?
    let target: RoutineTargetSpec?
    /// The schedule and the destination, said by the daemon's own describers.
    let whenLabel: String
    let targetLabel: String
    let nextRunAt: Double?
    /// The next few fire times, for the reminders. Absent from an older daemon, which
    /// then carries only `nextRunAt`.
    let nextRuns: [Double]
    let enabled: Bool
    /// Whether its own ceiling stopped it, which is not the person pausing it. Absent
    /// from an older daemon, which only knows paused.
    let finished: Bool
    /// The tools it may use unattended, approved when it was made.
    let allow: [String]
    let silent: Bool?
    /// What a run that had nothing to report does, in the daemon's words. Nil when
    /// every run speaks, and on a daemon that predates the mode.
    let silentLabel: String?
    let lastRunAt: Double?
    let lastResult: String?

    private enum CodingKeys: String, CodingKey {
        case id, name, icon, prompt, when, target, whenLabel, targetLabel, nextRunAt, nextRuns, enabled, allow, lastRunAt, lastResult
        case finished, silent, silentLabel
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decodeIfPresent(String.self, forKey: .name)
        icon = try container.decodeIfPresent(String.self, forKey: .icon)
        prompt = try container.decodeIfPresent(String.self, forKey: .prompt) ?? ""
        when = try container.decodeIfPresent(RoutineWhenSpec.self, forKey: .when)
        target = try container.decodeIfPresent(RoutineTargetSpec.self, forKey: .target)
        whenLabel = try container.decodeIfPresent(String.self, forKey: .whenLabel) ?? ""
        targetLabel = try container.decodeIfPresent(String.self, forKey: .targetLabel) ?? ""
        nextRunAt = try container.decodeIfPresent(Double.self, forKey: .nextRunAt)
        nextRuns = try container.decodeIfPresent([Double].self, forKey: .nextRuns) ?? []
        enabled = try container.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        finished = try container.decodeIfPresent(Bool.self, forKey: .finished) ?? false
        allow = try container.decodeIfPresent([String].self, forKey: .allow) ?? []
        silent = try container.decodeIfPresent(Bool.self, forKey: .silent)
        silentLabel = try container.decodeIfPresent(String.self, forKey: .silentLabel)
        lastRunAt = try container.decodeIfPresent(Double.self, forKey: .lastRunAt)
        lastResult = try container.decodeIfPresent(String.self, forKey: .lastResult)
    }

    /// What the row says: the name it was given, or the words it opened with.
    var label: String {
        let named = (name ?? "").trimmingCharacters(in: .whitespaces)
        if !named.isEmpty { return named }
        let opening = prompt.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\n", with: " ")
        return opening.isEmpty ? "Routine" : String(opening.prefix(70))
    }

    /// When it will fire, from the schedule itself: the projected list, or the one time
    /// an older daemon sends. Empty while it is paused.
    var upcoming: [Double] {
        nextRuns.isEmpty ? (nextRunAt.map { [$0] } ?? []) : nextRuns
    }

    var failed: Bool { lastResult == "error" }
}

/// One run of a routine, as the history lists it.
struct RoutineRun: Decodable, Identifiable, Hashable {
    let id: String
    let at: Double
}

/// A page of a routine's runs, with the count behind it so the list knows when to stop.
struct RoutineRuns: Decodable {
    let total: Int
    let runs: [RoutineRun]

    private enum CodingKeys: String, CodingKey { case total, runs }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        total = try container.decodeIfPresent(Int.self, forKey: .total) ?? 0
        runs = try container.decodeIfPresent([RoutineRun].self, forKey: .runs) ?? []
    }
}

/// What firing a routine now answered, and the id of the run it made.
struct RoutineRunResult: Decodable {
    let runId: String?
    let running: Bool?
    let answer: String
    let failure: String?

    private enum CodingKeys: String, CodingKey { case runId, running, answer, failure }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        runId = try container.decodeIfPresent(String.self, forKey: .runId)
        running = try container.decodeIfPresent(Bool.self, forKey: .running)
        answer = try container.decodeIfPresent(String.self, forKey: .answer) ?? ""
        failure = try container.decodeIfPresent(String.self, forKey: .failure)
    }
}

/// Live or finished status of one routine run.
struct RoutineRunStatus: Decodable {
    let running: Bool
    let failure: String?
    let messages: [WireMessage]
}

/// One run as the front page's timeline lists it, across every routine.
struct RoutineFeedEntry: Decodable, Identifiable, Hashable {
    /// The routine the run belongs to — the id a tap opens its page by.
    let routineId: String
    let runId: String
    /// The routine's name, or the words it opened with.
    let routine: String
    let icon: String?
    let at: Double
    let answer: String

    /// The run is the row, so it is what a list keys on — a routine's page is reached
    /// through `routineId` on a tap, not by the row's identity.
    var id: String { runId }

    private enum CodingKeys: String, CodingKey {
        case routineId = "id"
        case runId, routine, icon, at, answer
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        routineId = try container.decode(String.self, forKey: .routineId)
        runId = try container.decodeIfPresent(String.self, forKey: .runId) ?? routineId
        routine = try container.decodeIfPresent(String.self, forKey: .routine) ?? ""
        icon = try container.decodeIfPresent(String.self, forKey: .icon)
        at = try container.decodeIfPresent(Double.self, forKey: .at) ?? 0
        answer = try container.decodeIfPresent(String.self, forKey: .answer) ?? ""
    }
}

/// One task inside a persistent list.
struct TaskListItem: Decodable, Identifiable, Hashable {
    let id: String
    let content: String
    let completed: Bool
    let createdAt: Double

    private enum CodingKeys: String, CodingKey {
        case id, content, completed, createdAt
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        content = try container.decodeIfPresent(String.self, forKey: .content) ?? ""
        completed = try container.decodeIfPresent(Bool.self, forKey: .completed) ?? false
        createdAt = try container.decodeIfPresent(Double.self, forKey: .createdAt) ?? 0
    }
}

/// A persistent named task list shared across all sessions.
struct TaskList: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let createdAt: Double
    let items: [TaskListItem]

    private enum CodingKeys: String, CodingKey {
        case id, name, createdAt, items
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        createdAt = try container.decodeIfPresent(Double.self, forKey: .createdAt) ?? 0
        items = try container.decodeIfPresent([TaskListItem].self, forKey: .items) ?? []
    }

    var openCount: Int { items.filter { !$0.completed }.count }
    var completedCount: Int { items.filter(\.completed).count }
    var lastActivity: Double { items.reduce(createdAt) { max($0, $1.createdAt) } }
}

/// What a task list action answers: the sentence it produced, and the updated lists.
struct TaskListActionOutcome: Decodable {
    let result: String
    let lists: [TaskList]

    private enum CodingKeys: String, CodingKey { case result, lists }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        result = try container.decodeIfPresent(String.self, forKey: .result) ?? ""
        lists = try container.decodeIfPresent([TaskList].self, forKey: .lists) ?? []
    }
}

/// A folder a session may work in, as the daemon draws it.
struct Project: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let path: String
    /// The mark it wears, one of the core's project icons. Absent until one is chosen; the
    /// screens draw the neutral folder either way, and an id this build does not know is
    /// kept as it came so a later write does not erase it.
    let icon: String?
    /// Why the folder cannot be worked in right now, when it cannot. The daemon says it
    /// rather than this screen inferring it from a path that stopped existing.
    let error: String?

    private enum CodingKeys: String, CodingKey {
        case id, name, path, icon, error
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        path = try container.decodeIfPresent(String.self, forKey: .path) ?? ""
        icon = try container.decodeIfPresent(String.self, forKey: .icon)
        error = try container.decodeIfPresent(String.self, forKey: .error)
    }
}

/// What a project action answers: the sentence it produced, and the updated list.
struct ProjectActionOutcome: Decodable {
    let result: String
    let projects: [Project]

    private enum CodingKeys: String, CodingKey { case result, projects }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        result = try container.decodeIfPresent(String.self, forKey: .result) ?? ""
        projects = try container.decodeIfPresent([Project].self, forKey: .projects) ?? []
    }
}

/// One folder inside the one being listed.
struct FolderEntry: Decodable, Identifiable, Hashable {
    let name: String
    let path: String

    var id: String { path }
}

/// A folder of the machine Milo runs on, as the picker draws it.
struct FolderListing: Decodable {
    let path: String
    let name: String
    /// Where "up" goes; absent at the filesystem root, so the control is not offered there.
    let parent: String?
    let folders: [FolderEntry]
    /// True when the list was cut at its ceiling, so the screen says it rather than pretending.
    let truncated: Bool

    private enum CodingKeys: String, CodingKey {
        case path, name, parent, folders, truncated
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = try container.decodeIfPresent(String.self, forKey: .path) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        parent = try container.decodeIfPresent(String.self, forKey: .parent)
        folders = try container.decodeIfPresent([FolderEntry].self, forKey: .folders) ?? []
        truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
    }
}

/// One entry of a project's folder, as the daemon nests it.
struct WorkNode: Decodable, Identifiable, Hashable {
    let kind: String
    let name: String
    /// Path relative to the project's folder — what opening it asks for.
    let rel: String
    let size: Double?
    let children: [WorkNode]

    var id: String { rel }
    var isFolder: Bool { kind == "folder" }

    private enum CodingKeys: String, CodingKey {
        case kind, name, rel, size, children
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "file"
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        rel = try container.decodeIfPresent(String.self, forKey: .rel) ?? ""
        size = try container.decodeIfPresent(Double.self, forKey: .size)
        children = try container.decodeIfPresent([WorkNode].self, forKey: .children) ?? []
    }
}

/// A project's folder as the daemon walked it, cut and all.
struct WorkTree: Decodable {
    let nodes: [WorkNode]
    /// How many files the tree holds — what was walked, not what is on disk.
    let files: Int
    /// True when the walk hit its ceiling: what is drawn is the first part of the tree.
    let truncated: Bool
    /// Folders the walk could not read, in its own words.
    let warnings: [String]

    private enum CodingKeys: String, CodingKey {
        case nodes, files, truncated, warnings
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        nodes = try container.decodeIfPresent([WorkNode].self, forKey: .nodes) ?? []
        files = try container.decodeIfPresent(Int.self, forKey: .files) ?? 0
        truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        warnings = try container.decodeIfPresent([String].self, forKey: .warnings) ?? []
    }
}

/// One page of a project's file, cut where the agent's own reader cuts it.
struct WorkFilePage: Decodable {
    /// The path that was asked for, as it was asked for.
    let rel: String
    let name: String
    let size: Double
    /// The page's lines, numbered from `from`. Empty for an empty file.
    let text: String
    /// The 1-based line this page starts at.
    let from: Int
    /// How many lines the whole file has.
    let total: Int
    /// The 1-based line the next page starts at; absent on the last page.
    let next: Int?

    private enum CodingKeys: String, CodingKey {
        case rel, name, size, text, from, total, next
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        rel = try container.decodeIfPresent(String.self, forKey: .rel) ?? ""
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
        size = try container.decodeIfPresent(Double.self, forKey: .size) ?? 0
        text = try container.decodeIfPresent(String.self, forKey: .text) ?? ""
        from = try container.decodeIfPresent(Int.self, forKey: .from) ?? 1
        total = try container.decodeIfPresent(Int.self, forKey: .total) ?? 0
        next = try container.decodeIfPresent(Int.self, forKey: .next)
    }
}

/// One line of a hunk, with the line it is on in either file.
struct WorkDiffLine: Decodable, Identifiable, Hashable {
    let kind: String
    /// The line's own text, without the diff's leading marker.
    let text: String
    /// The line's number before the change, when the line is in that file.
    let old: Int?
    /// The line's number after the change, when the line is in that file.
    let new: Int?

    /// The three fields together are what a line is: no two of them in one hunk share it.
    var id: String { "\(kind):\(old ?? 0):\(new ?? 0)" }
    var isAdd: Bool { kind == "add" }
    var isRemove: Bool { kind == "remove" }
    /// The marker the diff itself draws in the margin.
    var mark: String { isAdd ? "+" : isRemove ? "−" : " " }

    private enum CodingKeys: String, CodingKey {
        case kind, text, old, new
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "context"
        text = try container.decodeIfPresent(String.self, forKey: .text) ?? ""
        old = try container.decodeIfPresent(Int.self, forKey: .old)
        new = try container.decodeIfPresent(Int.self, forKey: .new)
    }
}

/// One hunk: where it starts in either file, and what changed there.
struct WorkDiffHunk: Decodable, Identifiable, Hashable {
    /// The header's own numbers, as git wrote them: `-12,7 +12,9`.
    let header: String
    let lines: [WorkDiffLine]

    var id: String { header }

    private enum CodingKeys: String, CodingKey {
        case header, lines
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        header = try container.decodeIfPresent(String.self, forKey: .header) ?? ""
        lines = try container.decodeIfPresent([WorkDiffLine].self, forKey: .lines) ?? []
    }
}

/// One changed file, as the Work screen draws it.
struct WorkDiffFile: Decodable, Identifiable, Hashable {
    /// Path relative to the project's folder — the new one when it was renamed.
    let path: String
    /// Where it came from, when it was renamed or moved.
    let from: String?
    let additions: Int
    let deletions: Int
    let hunks: [WorkDiffHunk]
    /// Why there is nothing to draw — a binary file, only its mode changed, or git does
    /// not track it yet. The core's own sentence, so both surfaces say the same thing.
    let note: String?

    var id: String { path }

    private enum CodingKeys: String, CodingKey {
        case path, from, additions, deletions, hunks, note
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        path = try container.decodeIfPresent(String.self, forKey: .path) ?? ""
        from = try container.decodeIfPresent(String.self, forKey: .from)
        additions = try container.decodeIfPresent(Int.self, forKey: .additions) ?? 0
        deletions = try container.decodeIfPresent(Int.self, forKey: .deletions) ?? 0
        hunks = try container.decodeIfPresent([WorkDiffHunk].self, forKey: .hunks) ?? []
        note = try container.decodeIfPresent(String.self, forKey: .note)
    }
}

/// What a project's folder has changed: read from git, or nothing to read at all.
struct WorkDiff: Decodable {
    let source: String
    let files: [WorkDiffFile]
    let truncated: Bool
    /// Whether the repository has a commit to compare against. A repository that has just
    /// been started has none — everything in it counts as new — so the screen offers to
    /// record the first state instead of drawing the whole folder as one change.
    let committed: Bool
    /// Why there is nothing to read, when the folder is not a repository.
    let reason: String?

    var isGit: Bool { source == "git" }

    private enum CodingKeys: String, CodingKey {
        case source, files, truncated, committed, reason
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        source = try container.decodeIfPresent(String.self, forKey: .source) ?? "none"
        files = try container.decodeIfPresent([WorkDiffFile].self, forKey: .files) ?? []
        truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        committed = try container.decodeIfPresent(Bool.self, forKey: .committed) ?? false
        reason = try container.decodeIfPresent(String.self, forKey: .reason)
    }
}

/// Whether a project's folder carries rules of its own. The `prompt` — what a session is told
/// to write or improve the file — rides along, so the phone and the browser ask with the same
/// words instead of each keeping a copy of its own.
struct ProjectRules: Decodable {
    /// `present`, `absent` or `unreadable`.
    let kind: String
    /// Which file carries the rules: `AGENTS.md`, or `CLAUDE.md` when it is the fallback.
    let file: String?
    /// Why the file could not be read, when it could not.
    let error: String?
    /// What a session is told to write or improve the file. The same words on every surface.
    let prompt: String

    var carriesRules: Bool { kind == "present" }
    var isUnreadable: Bool { kind == "unreadable" }

    private enum CodingKeys: String, CodingKey {
        case kind, file, error, prompt
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? "absent"
        file = try container.decodeIfPresent(String.self, forKey: .file)
        error = try container.decodeIfPresent(String.self, forKey: .error)
        prompt = try container.decodeIfPresent(String.self, forKey: .prompt) ?? ""
    }
}

struct UpdateBadgeSummary: Decodable, Equatable {
    let version: String
    let commit: String?
    let branch: String?
    let active: Bool
    let hasUpdate: Bool
    let incoming: Int
    let canRollback: Bool
    let checkIntervalMinutes: Int?
}

struct InstallVersionInfo: Decodable, Equatable {
    let version: String
    let installRoot: String
    let isGitRepo: Bool
    let commit: String?
    let fullCommit: String?
    let branch: String?
    let commitDate: String?
    let dirty: Bool?
}

struct UpdateServiceInfo: Decodable, Equatable {
    let kind: String
    let installed: Bool
    let running: Bool
    let system: Bool

    var label: String {
        guard installed else { return "Manual server" }
        let name: String = switch kind {
        case "systemd": "systemd"
        case "launchd": "launchd"
        case "windows": "Task Scheduler"
        default: "Service"
        }
        return running ? "\(name) · running" : "\(name) · stopped"
    }
}

struct UpdateReleaseSummary: Decodable, Equatable {
    let fromCommit: String
    let toCommit: String
    let fromBranch: String?
    let toBranch: String?
    let release: String
}

struct UpdateCommit: Decodable, Equatable, Identifiable {
    let hash: String
    let area: String?
    let subject: String

    var id: String { hash }
}

struct UpdateStep: Decodable, Equatable, Identifiable {
    let id: String
    let label: String
    let status: String
    let detail: String?
    let startedAt: Double?
    let finishedAt: Double?
    let durationMs: Double?
}

struct UpdateProgressSnapshot: Decodable, Equatable {
    let id: String
    let mode: String
    let phase: String
    let startedAt: Double
    let finishedAt: Double?
    let durationMs: Double?
    let percent: Int
    let currentStep: String?
    let label: String?
    let fromCommit: String?
    let toCommit: String?
    let branch: String?
    let incoming: Int?
    let commits: [UpdateCommit]
    let steps: [UpdateStep]
    let notes: [String]
    let logs: [String]
    let error: String?
    let logFile: String?
    let pid: Int?
    let restartRequired: Bool?
    let serviceRestarted: Bool?
    let outcome: String?
    let workerStale: Bool?
}

struct UpdateCheckResult: Decodable, Equatable {
    let checkedAt: Double
    let branch: String?
    let currentCommit: String
    let remoteCommit: String
    let incoming: Int
    let upToDate: Bool
    let diverged: Bool
    let dirty: Bool
    let detached: Bool
    let commits: [UpdateCommit]
    let canUpdate: Bool
    let disabledReason: String?
}

struct UpdateOverview: Decodable, Equatable {
    let installed: InstallVersionInfo
    let service: UpdateServiceInfo
    let canUpdate: Bool
    let disabledReason: String?
    let canRollback: Bool
    let rollbackTarget: UpdateReleaseSummary?
    let active: Bool
    let run: UpdateProgressSnapshot?
    let lastCheck: UpdateCheckResult?
    let checkIntervalMinutes: Int?
}

struct UpdatePreferencesResponse: Decodable, Equatable {
    let checkIntervalMinutes: Int
    let summary: UpdateBadgeSummary
}

struct UpdateLaunchResponse: Decodable, Equatable {
    let id: String
    let run: UpdateProgressSnapshot
}

enum UpdateFormatting {
    static let intervalOptions: [Int] = [0, 15, 30, 60, 360]

    static func count(_ value: Int?) -> String {
        guard let value, value > 0 else { return "" }
        return value > 99 ? "99+" : String(value)
    }

    static func intervalLabel(_ minutes: Int) -> String {
        switch minutes {
        case 0: return "Off"
        case 15: return "Every 15 min"
        case 30: return "Every 30 min"
        case 60: return "Every hour"
        case 360: return "Every 6 hours"
        default: return "Every \(minutes) min"
        }
    }

    static func duration(_ ms: Double?) -> String {
        guard let ms, ms.isFinite, ms >= 0 else { return "" }
        let secs = ms / 1000
        if secs < 60 { return String(format: "%.1fs", secs) }
        let mins = Int(secs / 60)
        let rem = Int((secs.truncatingRemainder(dividingBy: 60)).rounded())
        return "\(mins)m \(String(format: "%02d", rem))s"
    }

    static func outcomeLabel(_ outcome: String?) -> String {
        switch outcome {
        case "updated": return "Updated"
        case "switched": return "Switched"
        case "rebuilt": return "Rebuilt"
        case "rolled-back": return "Rolled back"
        case "up-to-date": return "Up to date"
        default: return "Finished"
        }
    }
}


