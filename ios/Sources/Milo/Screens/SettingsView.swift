import SwiftUI
import UIKit

/**
 The settings the daemon owns. Nothing is kept on the phone: the screen reads the
 daemon's `overview` and writes with the daemon's own actions, so the terminal,
 the browser and this cannot come to disagree about what is configured.

 Three exceptions, each marked where it sits, and all because the subject is this phone's
 own screen rather than the install: appearance (system, light or dark), how the screen
 folds a chain of tool calls, and the reply notice, which only the phone it is shown on
 can raise.
 */
struct SettingsView: View {
    let account: Account
    var embeddedInHub = false
    var showDone = true
    var onOpenSession: (() -> Void)? = nil
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// The phone's own color scheme override (`system`, `light`, `dark`). It lives here
    /// because the whole sheet follows it; the Display page edits the same value through
    /// a binding rather than reading the key a second time.
    @AppStorage("appearance") private var appearance = "system"
    @State private var confirmUnpair = false
    @State private var path: [AppModel.SettingsRoute] = []

    private var colorScheme: ColorScheme? {
        switch appearance {
        case "light": return .light
        case "dark": return .dark
        default: return nil
        }
    }

    var body: some View {
        Group {
            if embeddedInHub {
                listContent
            } else {
                NavigationStack(path: $path) {
                    listContent
                }
                .tint(MiloTheme.accent)
                .preferredColorScheme(colorScheme)
                .presentationBackground(MiloTheme.background)
                .overlay(alignment: .bottom) {
                    MiloNoteToast(edge: .bottom, padding: MiloTheme.Space.four)
                }
            }
        }
    }

    private var listContent: some View {
        List {
                // The sections the browser lists, in its own order: one row per
                // category, an icon and its name. The value each one holds is read on
                // its own page, not previewed here.
                Section {
                    category(
                        "Provider & model",
                        icon: "cpu",
                        warning: model.missingCredential("provider").map { $0.provider == "chatgpt" ? "Not signed in" : "Missing key" }
                    ) {
                        ProviderSettingsView()
                    }
                    category("API keys", icon: "key") {
                        ApiKeysSettingsView()
                    }
                    category(
                        "Memory",
                        icon: "cylinder",
                        warning: model.hasMissingCredential(in: ["embedding"]) ? "Missing key" : nil
                    ) {
                        MemorySettingsView(onOpenSession: { id in
                            dismiss()
                            onOpenSession?()
                            Task {
                                await model.resume(id)
                            }
                        })
                    }
                    category(
                        "Gateways",
                        icon: "server.rack",
                        warning: model.hasMissingCredential(in: ["gateway"]) ? "Missing token" : nil
                    ) {
                        GatewaysSettingsView()
                    }
                    category("Web", icon: "globe") {
                        WebSettingsView()
                    }
                    category(
                        "Tools",
                        icon: "wrench.and.screwdriver",
                        warning: toolsWarningText
                    ) {
                        ToolsSettingsView(onOpenSession: {
                            dismiss()
                            onOpenSession?()
                        })
                    }
                    category("MCP", icon: "puzzlepiece.extension") {
                        McpSettingsView()
                    }
                    category(
                        "Permissions",
                        icon: "shield",
                        warning: model.missingCredential("classifier").map { $0.env != nil ? "Missing key" : "Reviewer off" }
                    ) {
                        PermissionsSettingsView()
                    }
                    category("Appearance", icon: "paintpalette") {
                        DisplaySettingsView(appearance: $appearance)
                    }
                    category("Skills", icon: "sparkles") {
                        SkillsSettingsView()
                    }
                    category("Sessions", icon: "clock.arrow.circlepath") {
                        SessionsSettingsView()
                    }
                    category(
                        "Updates",
                        icon: "arrow.down.circle",
                        badgeDot: model.updateSummary?.active == true,
                        badgeCount: model.updateSummary?.active == true ? nil : model.updateSummary?.incoming
                    ) {
                        UpdatesSettingsView()
                    }
                }

                Section("Daemon") {
                    LabeledContent("Address", value: account.display)
                    LabeledContent("State", value: model.connection.wording)
                }

                SettingsErrorSection()

                Section {
                    Button("Unpair this phone", role: .destructive) {
                        confirmUnpair = true
                    }
                    .confirmationDialog("Unpair this phone?", isPresented: $confirmUnpair, titleVisibility: .visible) {
                        Button("Unpair", role: .destructive) { model.unpair(); dismiss() }
                        Button("Cancel", role: .cancel) {}
                    } message: {
                        Text("You will need a new pairing code to reconnect. The daemon and its history stay on the host.")
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .miloWallpaperBackground(grouped: true)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            // The index carries no header on its first section, and the list reserves
            // room for one either way — a blank band above the first row. Both of these
            // are what that band is made of.
            .contentMargins(.top, 0, for: .scrollContent)
            .environment(\.defaultMinListHeaderHeight, 0)
            .toolbar {
                if !embeddedInHub && showDone {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Done") { dismiss() }
                    }
                }
            }
            .task {
                await model.loadSettings()
                if let route = model.requestedSettingsRoute {
                    model.requestedSettingsRoute = nil
                    path = [route]
                }
            }
            .navigationDestination(for: AppModel.SettingsRoute.self) { route in
                switch route {
                case .providers:
                    ProviderSettingsView()
                        .miloTabBarHidden(true)
                }
            }
            .onChange(of: model.requestedSettingsRoute) { _, route in
                guard let route else { return }
                model.requestedSettingsRoute = nil
                path = [route]
            }
            .onChange(of: model.onlineEpoch) { _, _ in
                Task { await model.loadSettings() }
            }
    }

    private var toolsWarningText: String? {
        let searchMissing = model.hasMissingCredential(in: ["search"])
        let googleMissing = model.hasMissingCredential(in: ["google"])
        if searchMissing && googleMissing { return "Needs setup" }
        if searchMissing { return "Missing key" }
        if googleMissing { return "Not connected" }
        return nil
    }

    /// One category: its icon, its name, and the page behind it. Nothing about what is
    /// set appears here — the value belongs on the page, once.
    private func category<Destination: View>(
        _ title: String,
        icon: String,
        warning: String? = nil,
        badgeDot: Bool = false,
        badgeCount: Int? = nil,
        @ViewBuilder destination: () -> Destination
    ) -> some View {
        NavigationLink {
            destination()
                .miloTabBarHidden(true)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    // The page's own ink, not the muted secondary: the icon is how a
                    // category is recognised, and a caption weight read as a hairline.
                    .font(MiloTheme.Text.body.weight(.semibold))
                    .foregroundStyle(MiloTheme.foreground)
                    .frame(width: 24, alignment: .center)
                Text(title)
                if let warning {
                    Spacer(minLength: 0)
                    HStack(spacing: 4) {
                        Image(systemName: "exclamationmark.triangle.fill")
                        Text(warning)
                    }
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.warning)
                } else if badgeDot {
                    Spacer(minLength: 0)
                    Circle()
                        .fill(MiloTheme.accent)
                        .frame(width: 7, height: 7)
                } else if let badgeCount, badgeCount > 0 {
                    Spacer(minLength: 0)
                    Text(UpdateFormatting.count(badgeCount))
                        .font(MiloTheme.Text.meta.monospaced().weight(.semibold))
                        .foregroundStyle(MiloTheme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(MiloTheme.accent.opacity(0.14), in: Capsule())
                        .monospacedDigit()
                }
            }
        }
    }
}

// MARK: - Provider & model

private struct CustomProviderDraft: Identifiable {
    let id = UUID()
    let editingId: String?
    var name: String
    var baseURL: String
    var wire: String
    var keyless: Bool
    var apiKey = ""
}

private struct ProviderSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var picker = false
    @State private var copiedCode = false
    @State private var customDraft: CustomProviderDraft?

    var body: some View {
        List {
            Section("Model") {
                Button { picker = true } label: {
                    LabeledContent("Model", value: model.modelDisplayName)
                }
            }
            // How hard the model thinks: the same slider the picker carries, so the value
            // is read and moved in one shape wherever it is set.
            Section("Reasoning effort") {
                ReasoningSlider(efforts: model.efforts, value: model.effort) { level in
                    Task { await model.setEffort(level) }
                }
            }
            Section {
                ForEach(model.customProviders, id: \.id) { item in
                    Button {
                        customDraft = CustomProviderDraft(
                            editingId: item.id,
                            name: item.config.name ?? item.id,
                            baseURL: item.config.baseURL ?? "",
                            wire: item.config.wire ?? "openai",
                            keyless: item.config.keyless ?? false
                        )
                    } label: {
                        HStack(spacing: 12) {
                            ProviderMark(id: item.id, size: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.config.name ?? item.id)
                                    .foregroundStyle(MiloTheme.foreground)
                                Text(customSummary(id: item.id, config: item.config))
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.muted)
                                    .lineLimit(1)
                            }
                            Spacer()
                            if item.id == model.providerId {
                                Text("Active")
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.muted)
                            }
                        }
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        if item.id != model.providerId {
                            Button("Remove", role: .destructive) {
                                Task { _ = await model.removeCustomProvider(id: item.id) }
                            }
                        }
                    }
                }
                Button("Add custom provider") {
                    customDraft = CustomProviderDraft(
                        editingId: nil,
                        name: "",
                        baseURL: "",
                        wire: "openai",
                        keyless: false
                    )
                }
            } header: {
                Text("Custom providers")
            } footer: {
                Text("Connect any OpenAI-compatible, Anthropic, or local endpoint with its own API key.")
            }
            Section {
                if model.chatGpt?.signedIn == true {
                    let accounts = chatGptAccounts
                    ForEach(accounts) { account in
                        let title = account.email ?? account.accountId
                        let plan = account.planName ?? account.planType.map { $0.prefix(1).uppercased() + String($0.dropFirst()) }
                        ProviderAccountRow(
                            title: title,
                            subtitle: accountSubtitle(detail: plan, active: account.active),
                            active: account.active,
                            actionTitle: "Sign out",
                            actionAccessibilityLabel: "Sign out \(title)",
                            busy: false,
                            onSelect: {
                                guard !account.active else { return }
                                Task { await model.switchProviderAccount(providerId: "chatgpt", accountId: account.accountId) }
                            },
                            onAction: {
                                Task { await model.signOutChatGpt(accountId: account.accountId) }
                            }
                        )
                    }
                    if let error = model.chatGpt?.error, !error.isEmpty {
                        Text(error)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.danger)
                        Button("Sign in again") {
                            Task { await model.signInChatGpt(fresh: true) }
                        }
                    }
                    if model.chatGptLogin == nil {
                        Button("Add account") {
                            Task { await model.signInChatGpt(fresh: true) }
                        }
                    }
                } else if model.chatGptLogin == nil {
                    Button("Sign in with ChatGPT") {
                        Task { await model.signInChatGpt() }
                    }
                    Text("Uses the ChatGPT (Codex) subscription instead of an API key.")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }
                if let prompt = model.chatGptLogin {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Open the sign-in page and enter this code:")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                        if let text = prompt.url, let url = URL(string: text) {
                            Link(text, destination: url)
                                .font(MiloTheme.Text.body)
                        }
                        VStack(spacing: 12) {
                            Text(prompt.userCode ?? "—")
                                .font(.system(.title, design: .monospaced).weight(.semibold))
                                .tracking(2)
                                .textSelection(.enabled)
                                .lineLimit(1)
                                .minimumScaleFactor(0.7)
                            Button {
                                guard let code = prompt.userCode else { return }
                                UIPasteboard.general.string = code
                                copiedCode = true
                                Task {
                                    try? await Task.sleep(for: .seconds(1.5))
                                    copiedCode = false
                                }
                            } label: {
                                Label(copiedCode ? "Copied" : "Copy code", systemImage: copiedCode ? "checkmark" : "doc.on.doc")
                                    .font(MiloTheme.Text.small.weight(.semibold))
                                    .foregroundStyle(MiloTheme.foreground)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(Capsule().fill(MiloTheme.surface))
                            }
                            .buttonStyle(PressableStyle())
                            .disabled(prompt.userCode == nil)
                            .accessibilityLabel(copiedCode ? "Code copied" : "Copy code")
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 16)
                        .padding(.horizontal, 12)
                        .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Waiting for sign-in…")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        }
                        Button("Cancel") { model.cancelChatGptSignIn() }
                            .font(MiloTheme.Text.small)
                    }
                }
            } header: {
                Text("ChatGPT")
            }
            SettingsErrorSection()
        }
        .navigationTitle("Provider & model")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $picker) { ModelPickerSheet() }
        .sheet(item: $customDraft) { draft in
            CustomProviderSheet(draft: draft)
        }
        .task(id: model.providerId) {
            if !model.providerId.isEmpty,
               model.catalogProvider != model.providerId || model.models.isEmpty {
                await model.loadModels(from: model.providerId)
            }
        }
    }

    private var chatGptAccounts: [SettingsOverview.ChatGptAccountSummary] {
        if let list = model.chatGpt?.accounts, !list.isEmpty { return list }
        guard model.chatGpt?.signedIn == true else { return [] }
        return [
            SettingsOverview.ChatGptAccountSummary(
                accountId: model.chatGpt?.activeAccountId ?? "active",
                email: model.chatGpt?.email,
                planType: model.chatGpt?.planType,
                planName: model.chatGpt?.planName,
                expiresAt: model.chatGpt?.expiresAt,
                active: true
            ),
        ]
    }

    private func customSummary(id: String, config: SettingsOverview.ProviderConfig) -> String {
        let base = config.baseURL ?? ""
        let keyText: String
        if config.keyless == true {
            keyText = "No key required"
        } else if model.auth?.providers[id]?.set == true {
            keyText = "Key set"
        } else {
            keyText = "No key"
        }
        return base.isEmpty ? keyText : "\(base) · \(keyText)"
    }
}

private func accountSubtitle(detail: String?, active: Bool) -> String? {
    let trimmed = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !trimmed.isEmpty {
        return active ? "\(trimmed) · Active" : trimmed
    }
    return active ? "Active" : nil
}

private struct ProviderAccountRow: View {
    let title: String
    let subtitle: String?
    let active: Bool
    let actionTitle: String
    let actionAccessibilityLabel: String
    let busy: Bool
    let onSelect: () -> Void
    let onAction: () -> Void

    var body: some View {
        HStack(spacing: MiloTheme.Space.two) {
            Button(action: onSelect) {
                HStack(spacing: MiloTheme.Space.two) {
                    Circle()
                        .fill(active ? MiloTheme.accent : MiloTheme.muted.opacity(0.4))
                        .frame(width: 6, height: 6)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title)
                            .font(MiloTheme.Text.base)
                            .foregroundStyle(MiloTheme.foreground)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if let subtitle, !subtitle.isEmpty {
                            Text(subtitle)
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: MiloTheme.Space.two)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(busy)

            Button(role: .destructive, action: onAction) {
                Text(actionTitle)
                    .font(MiloTheme.Text.small.weight(.medium))
                    .foregroundStyle(MiloTheme.danger)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(MiloTheme.danger.opacity(0.10), in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.borderless)
            .disabled(busy)
            .accessibilityLabel(actionAccessibilityLabel)
        }
    }
}

private struct CustomProviderSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var draft: CustomProviderDraft
    @State private var busy = false
    @State private var confirmRemove = false

    init(draft: CustomProviderDraft) {
        _draft = State(initialValue: draft)
    }

    private var isActive: Bool {
        draft.editingId != nil && draft.editingId == model.providerId
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name", text: $draft.name, prompt: Text("Together AI"))
                    TextField("Endpoint URL", text: $draft.baseURL, prompt: Text("https://api.together.xyz/v1"))
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Picker("API format", selection: $draft.wire) {
                        Text("OpenAI").tag("openai")
                        Text("Anthropic").tag("anthropic")
                        Text("Responses").tag("responses")
                        Text("Auto").tag("auto")
                    }
                }

                Section {
                    Toggle("No API key required", isOn: $draft.keyless)
                    if !draft.keyless {
                        SecureField(
                            "API key",
                            text: $draft.apiKey,
                            prompt: Text(draft.editingId == nil ? "Paste API key" : "Leave empty to keep current key")
                        )
                        .textContentType(.password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    }
                } footer: {
                    Text("Turn on “No API key required” for local servers that do not use an API key.")
                }

                if let editingId = draft.editingId {
                    Section {
                        Button("Remove provider", role: .destructive) {
                            confirmRemove = true
                        }
                        .disabled(busy || isActive)
                    } footer: {
                        if isActive {
                            Text("Switch to another provider before removing this one.")
                        } else {
                            Text("Removes \(draft.name.isEmpty ? editingId : draft.name) and its stored API key.")
                        }
                    }
                }

                SettingsErrorSection()
            }
            .scrollContentBackground(.hidden)
            .miloWallpaperBackground(grouped: true)
            .navigationTitle(draft.editingId == nil ? "Add provider" : "Edit provider")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        busy = true
                        Task {
                            let ok = await model.saveCustomProvider(
                                id: draft.editingId,
                                name: draft.name,
                                baseURL: draft.baseURL,
                                wire: draft.wire,
                                keyless: draft.keyless,
                                apiKey: draft.keyless ? nil : draft.apiKey
                            )
                            busy = false
                            if ok { dismiss() }
                        }
                    }
                    .disabled(busy || draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || draft.baseURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .confirmationDialog("Remove custom provider?", isPresented: $confirmRemove, titleVisibility: .visible) {
                Button("Remove", role: .destructive) {
                    guard let editingId = draft.editingId else { return }
                    busy = true
                    Task {
                        let ok = await model.removeCustomProvider(id: editingId)
                        busy = false
                        if ok { dismiss() }
                    }
                }
            }
        }
        .tint(MiloTheme.accent)
        .presentationBackground(MiloTheme.background)
    }
}

// MARK: - Tools

private struct ToolsSettingsView: View {
    @Environment(AppModel.self) private var model
    var onOpenSession: (() -> Void)? = nil

    var body: some View {
        List {
            Section {
                NavigationLink {
                    WebSearchSettingsView()
                } label: {
                    HStack(alignment: .center, spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Web search")
                                .font(MiloTheme.Text.body)
                                .foregroundStyle(MiloTheme.foreground)
                            if model.searchMissingKey {
                                HStack(spacing: 4) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                    Text("Missing API key")
                                }
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.warning)
                            }
                        }
                        Spacer(minLength: 0)
                        Text(SettingsWording.searchProvider(model.searchProvider))
                            .foregroundStyle(MiloTheme.muted)
                    }
                }
                NavigationLink {
                    GoogleSettingsView()
                } label: {
                    LabeledContent("Google") {
                        if model.googleReport?.kind == "wanted" {
                            HStack(spacing: 4) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                Text("Not connected")
                            }
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.warning)
                        } else {
                            Text(googleSummary)
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }
                }
                NavigationLink {
                    BrowserSettingsView()
                } label: {
                    LabeledContent("Browser", value: model.browserEnabled ? (model.browserEngine == "blood" ? "On · Blood" : "On") : "Off")
                }
                NavigationLink {
                    ComputerUseSettingsView(onOpenSession: onOpenSession)
                } label: {
                    LabeledContent("Computer Use", value: model.computerEnabled ? "On" : "Off")
                }
            }
            SettingsErrorSection()
        }
        .navigationTitle("Tools")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var googleSummary: String {
        switch model.googleReport?.kind {
        case "connected": return model.googleReport?.email ?? "Connected"
        case "wanted": return "Not connected"
        default: return model.googleEnabled ? "On" : "Off"
        }
    }
}

private struct WebSearchSettingsView: View {
    @Environment(AppModel.self) private var model

    private var options: [SettingsOverview.SearchProviderOption] {
        if !model.searchProviderOptions.isEmpty {
            return model.searchProviderOptions
        }
        return model.searchProviders.map { id in
            SettingsOverview.SearchProviderOption(
                id: id,
                label: SettingsWording.searchProvider(id),
                note: ""
            )
        }
    }

    var body: some View {
        List {
            Section {
                ForEach(options) { option in
                    optionRow(option)
                }
            }
            if model.searchMissingKey {
                Section {
                    NavigationLink {
                        ApiKeysSettingsView()
                    } label: {
                        Text("Add \(SettingsWording.searchProvider(model.searchProvider)) API key")
                    }
                } footer: {
                    Text("Web search needs an API key before Milo can call it. Restart Milo after adding it.")
                }
            }
            SettingsErrorSection()
        }
        .navigationTitle("Web search")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func optionRow(_ option: SettingsOverview.SearchProviderOption) -> some View {
        let selected = model.searchProvider == option.id
        return Button {
            Task { await model.setSearchProvider(option.id) }
        } label: {
            HStack(alignment: .center, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(option.label)
                        .font(MiloTheme.Text.body)
                        .foregroundStyle(MiloTheme.foreground)
                    if !option.note.isEmpty {
                        Text(option.note)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if selected, model.searchMissingKey {
                        HStack(spacing: 4) {
                            Image(systemName: "exclamationmark.triangle.fill")
                            Text("Missing API key")
                        }
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.warning)
                        .padding(.top, 2)
                    }
                }
                Spacer(minLength: 0)
                if selected {
                    Image(systemName: "checkmark")
                        .foregroundStyle(MiloTheme.accent)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Display

private struct DisplaySettingsView: View {
    @Environment(AppModel.self) private var model
    /// Bound from the screen above, which applies it to the whole sheet.
    @Binding var appearance: String
    /// Read and written straight through: the chain under a message reads the same key,
    /// so a toggle here is a toggle there the moment it moves.
    @AppStorage("tools-folded") private var foldedTools = false
    /// The same shape for the phone's own reply notice: the key is the notifier's, so the
    /// switch that writes it and the reading that acts on it cannot come to disagree.
    @AppStorage(PhoneNotifications.replySetting) private var notifyReply = false
    @AppStorage(MiloWallpaper.gradientStorageKey) private var gradientEnabled = true

    var body: some View {
        List {
            Section {
                Picker("Appearance", selection: $appearance) {
                    Text("System theme").tag("system")
                    Text("Light theme").tag("light")
                    Text("Dark theme").tag("dark")
                }
                .tint(MiloTheme.accent)
                .id("appearance-\(model.effectivePalette.rawValue)")
                Toggle("Enable gradient", isOn: $gradientEnabled)
            } footer: {
                Text("Applies to this phone only.")
            }

            Section {
                Picker("Colour palette", selection: palette) {
                    ForEach(MiloPaletteId.allCases) { item in
                        Label {
                            Text(item == .peach ? "\(item.label) (Default)" : item.label)
                        } icon: {
                            Image(uiImage: MiloMark.menuImage(for: item, size: 22))
                        }
                        .tag(item)
                    }
                }
                .tint(MiloTheme.accent)
                .id("palette-\(model.effectivePalette.rawValue)")
                Toggle("Sync palette across Web and iPhone", isOn: paletteSync)
            } footer: {
                Text(model.paletteSync
                    ? "Shared across the browser and this phone."
                    : "Applies to this phone unless sync is turned on.")
            }

            Section {
                Picker("Tool detail", selection: tools) {
                    ForEach(model.toolLevels, id: \.self) { value in
                        Text(SettingsWording.of(value)).tag(value)
                    }
                }
                .tint(MiloTheme.accent)
                .id("tools-\(model.effectivePalette.rawValue)")
                Picker("Reasoning", selection: thinking) {
                    ForEach(model.thinkingLevels, id: \.self) { value in
                        Text(SettingsWording.of(value)).tag(value)
                    }
                }
                .tint(MiloTheme.accent)
                .id("thinking-\(model.effectivePalette.rawValue)")
                Toggle("Tool calls folded", isOn: $foldedTools)
                Toggle("Interactive widgets (GenUI)", isOn: genui)
            }

            Section {
                Toggle("Notify when Milo replies", isOn: $notifyReply)
            } header: {
                Text("Notifications")
            } footer: {
                // What the switch comes to, said once under it — including the one
                // thing that can stop it working, where the person looks for a reason.
                Text(notifyReply && model.notificationsAllowed == false
                    ? "Notifications are off for Milo. Allow them in iOS Settings."
                    : "A banner when an answer lands and the app is not on screen.")
            }

            SettingsErrorSection()
        }
        .navigationTitle("Appearance")
        .navigationBarTitleDisplayMode(.inline)
        // Read without prompting, so a switch left on from an earlier run cannot read
        // as a promise the phone is not allowed to keep.
        .task { await model.readNotificationPermission() }
        .onChange(of: notifyReply) { _, on in
            // Turning it on is the moment to ask; the answer either way is what the
            // footer under it reads.
            guard on else { return }
            Task { await model.askToNotify() }
        }
    }

    private var palette: Binding<MiloPaletteId> {
        Binding(
            get: { model.effectivePalette },
            set: { value in Task { await model.setPalette(value) } }
        )
    }

    private var paletteSync: Binding<Bool> {
        Binding(
            get: { model.paletteSync },
            set: { value in Task { await model.setPaletteSync(value) } }
        )
    }

    private var tools: Binding<String> {
        Binding(
            get: { model.toolDisplay },
            set: { value in Task { await model.setToolDisplay(value) } }
        )
    }

    private var thinking: Binding<String> {
        Binding(
            get: { model.thinking },
            set: { value in Task { await model.setThinking(value) } }
        )
    }

    private var genui: Binding<Bool> {
        Binding(
            get: { model.genui },
            set: { value in Task { await model.setGenui(value) } }
        )
    }
}

// MARK: - Memory

private struct MemorySettingsView: View {
    let onOpenSession: (String) -> Void
    @Environment(AppModel.self) private var model
    @State private var recallLimitText = ""
    @State private var noteQuery = ""
    @State private var noteOffset = 0
    @State private var editingNote: MemoryNote?
    @State private var noteText = ""
    @FocusState private var recallFocused: Bool

    var body: some View {
        List {
            Section {
                Toggle("Save facts automatically", isOn: derive)
                HStack {
                    Text("Notes used per reply")
                    Spacer()
                    TextField("Default", text: $recallLimitText)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .focused($recallFocused)
                        .frame(maxWidth: 110)
                }
            } footer: {
                Text("How many memories enter each question. Leave empty to use Milo's default.")
            }

            Section {
                embeddingChoice(
                    title: "Use this machine",
                    description: "Downloads the engine (~1.9 GB) and a model, and runs them on the host.",
                    selected: embeddingMode == "ollama",
                    detail: embeddingMode == "ollama" ? model.memoryEmbedding?.model : nil
                ) {
                    Task { await model.runSetupJob(kind: "embed-provision") }
                }

                embeddingChoice(
                    title: "Use OpenRouter",
                    description: "Uses the OpenRouter key. The notes leave the host machine.",
                    selected: embeddingMode == "openrouter",
                    detail: embeddingMode == "openrouter" ? model.memoryEmbedding?.model : nil
                ) {
                    Task { await model.setMemoryEmbeddingOpenRouter() }
                }

                embeddingChoice(
                    title: "Off (word matching only)",
                    description: "Recall matches exact keywords without embeddings.",
                    selected: embeddingMode == "off",
                    detail: nil
                ) {
                    Task { await model.clearMemoryEmbedding() }
                }
                .disabled(model.setupJob?.status == "running" || embeddingMode == "off")
            } header: {
                Text("Recall by meaning")
            } footer: {
                if model.memoryEmbedding != nil {
                    Text("Restart Milo to apply embedding changes.")
                }
            }

            if embeddingMode == "openrouter",
               model.missingCredential("embedding") != nil || (model.credentials.allSatisfy({ $0.id != "embedding" }) && model.auth?.providers["openrouter"]?.set != true) {
                Section {
                    NavigationLink {
                        ApiKeysSettingsView()
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.warning)
                                .accessibilityLabel("Missing API key")
                            Text("Add OpenRouter API key")
                        }
                    }
                } footer: {
                    Text("OpenRouter embeddings need an OpenRouter key; recall keeps to words until it is added.")
                }
            }

            SetupJobSection()

            Section {
                TextField("Search notes", text: $noteQuery)
                    .onChange(of: noteQuery) { _, _ in noteOffset = 0 }
                if let notes = model.memoryNotes {
                    if notes.isEmpty {
                        Text(noteQuery.isEmpty ? "Nothing is remembered yet." : "No notes match your search.")
                            .foregroundStyle(MiloTheme.muted)
                    } else {
                        ForEach(notes) { note in
                            VStack(alignment: .leading, spacing: 4) {
                                Text(note.text)
                                    .font(MiloTheme.Text.body)
                                MemoryNoteBadges(note: note)
                                if let source = note.source {
                                    Text("Source: “\(source.quote)”")
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.muted)
                                    Button("Open Session") { onOpenSession(source.session) }
                                        .font(MiloTheme.Text.small)
                                } else {
                                    Text("Source unavailable")
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.muted)
                                }
                                HStack {
                                    Text("Last said \(RelativeTime.when(note.createdAt)) · \(String(note.id.prefix(8)))")
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.muted)
                                    Spacer()
                                    MiloIconButton(systemName: "pencil", size: 14, span: 40, glass: true) {
                                        noteText = note.text
                                        editingNote = note
                                    }
                                    .accessibilityLabel("Edit note")
                                    .help("Edit note")
                                    MiloIconButton(systemName: "trash", size: 14, span: 40, glass: true) {
                                        Task { await model.forgetMemoryNote(note.id) }
                                    }
                                    .accessibilityLabel("Forget note")
                                    .help("Forget note")
                                }
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                                .buttonStyle(.borderless)
                            }
                            .padding(.vertical, 2)
                            .swipeActions(edge: .trailing) {
                                Button("Forget", role: .destructive) {
                                    Task { await model.forgetMemoryNote(note.id) }
                                }
                            }
                        }
                    }
                } else {
                    Text("Reading…")
                        .foregroundStyle(MiloTheme.muted)
                }
                if noteOffset > 0 || model.memoryNotesMore {
                    HStack {
                        Button("Previous") { noteOffset = max(0, noteOffset - 50) }.disabled(noteOffset == 0)
                        Spacer()
                        Button("Next") { noteOffset += 50 }.disabled(!model.memoryNotesMore)
                    }
                }
            } header: {
                if let stats = model.memoryStats {
                    Text("Notes · \(stats.facts)")
                } else {
                    Text("Notes")
                }
            } footer: {
                Text("Editing or forgetting a note does not erase past messages, which may still be recalled.")
                if let stats = model.memoryStats {
                    Text("\(SettingsWording.bytes(stats.bytes)) · \(stats.location)")
                }
            }

            SettingsErrorSection()
        }
        .navigationTitle("Memory")
        .navigationBarTitleDisplayMode(.inline)
        .scrollContentBackground(.hidden)
        .miloWallpaperBackground(grouped: true)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") {
                    recallFocused = false
                    commitRecallLimit()
                }
            }
        }
        .onAppear {
            recallLimitText = model.memoryRecallLimit.map(String.init) ?? ""
        }
        .onChange(of: model.memoryRecallLimit) { _, next in
            if !recallFocused {
                recallLimitText = next.map(String.init) ?? ""
            }
        }
        .onChange(of: recallFocused) { _, focused in
            if !focused { commitRecallLimit() }
        }
        .task(id: model.accountDisplay) {
            await model.ensureSettingsLoaded()
        }
        .task(id: "\(model.accountDisplay)\u{0}\(noteQuery)\u{0}\(noteOffset)") {
            await model.loadMemoryNotes(query: noteQuery, offset: noteOffset)
        }
        .alert("Edit note", isPresented: Binding(get: { editingNote != nil }, set: { if !$0 { editingNote = nil } })) {
            TextField("Note", text: $noteText)
            Button("Cancel", role: .cancel) { editingNote = nil }
            Button("Save") {
                guard let note = editingNote else { return }
                Task {
                    if await model.updateMemoryNote(note.id, text: noteText) {
                        editingNote = nil
                        await model.loadMemoryNotes(query: noteQuery, offset: noteOffset)
                    }
                }
            }
        }
    }

    private var derive: Binding<Bool> {
        Binding(
            get: { model.memoryDerive },
            set: { value in Task { await model.setMemoryDerive(value) } }
        )
    }

    private var embeddingMode: String {
        guard let embedding = model.memoryEmbedding else { return "off" }
        return embedding.provider == "ollama" ? "ollama" : "openrouter"
    }

    private func embeddingChoice(
        title: String,
        description: String,
        selected: Bool,
        detail: String?,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: MiloTheme.Space.three) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: MiloTheme.Space.two) {
                        Text(title)
                            .font(MiloTheme.Text.body)
                            .foregroundStyle(MiloTheme.foreground)
                        if let detail, !detail.isEmpty {
                            Text(detail)
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                                .lineLimit(1)
                        }
                    }
                    Text(description)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                if selected {
                    Image(systemName: "checkmark")
                        .foregroundStyle(MiloTheme.accent)
                }
            }
            .contentShape(Rectangle())
        }
        .disabled(model.setupJob?.status == "running")
    }

    private func commitRecallLimit() {
        let trimmed = recallLimitText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            guard model.memoryRecallLimit != nil else { return }
            Task { await model.setMemoryRecallLimit(nil) }
            return
        }
        guard let parsed = Int(trimmed), parsed >= 1 else {
            recallLimitText = model.memoryRecallLimit.map(String.init) ?? ""
            return
        }
        guard parsed != model.memoryRecallLimit else { return }
        Task { await model.setMemoryRecallLimit(parsed) }
    }
}

// MARK: - Google

private struct GoogleSettingsView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            Section {
                Toggle("Enable Gmail and Drive", isOn: enabled)
            } footer: {
                Text("Restart Milo to apply.")
            }

            if let report = model.googleReport {
                if report.kind == "connected" {
                    Section("Account") {
                        LabeledContent("Account", value: report.email ?? "Connected")
                        if let connectedAt = report.connectedAt, connectedAt.count >= 10 {
                            LabeledContent("Connected since", value: String(connectedAt.prefix(10)))
                        }
                        if let tier = report.tier {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Access: \(tier.label)")
                                    .font(MiloTheme.Text.body)
                                Text(tier.description)
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.muted)
                            }
                            .padding(.vertical, 2)
                        } else if let access = report.access {
                            LabeledContent("Access", value: access)
                        }
                    }

                    Section {
                        if !report.tools.isEmpty {
                            LabeledContent("Reading tools", value: report.tools.joined(separator: ", "))
                        }
                        if !report.writeTools.isEmpty {
                            LabeledContent("Write tools", value: report.writeTools.joined(separator: ", "))
                        }
                    } header: {
                        Text("Tools")
                    } footer: {
                        Text("To change access, run `milo google connect` on the machine Milo runs on. To disconnect, run `milo google forget`.")
                    }
                } else if report.kind == "wanted" {
                    Section("Connection") {
                        Text("The tools are on in the config, but no account has been allowed yet. Run `milo google connect` on the machine Milo runs on to choose the access level and sign in.")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                } else {
                    Section("Connection") {
                        Text("Create an OAuth client in Google's console once, then run `milo google connect` on the machine Milo runs on to choose how much access to grant.")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                }
            }

            SettingsErrorSection()
        }
        .navigationTitle("Google")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var enabled: Binding<Bool> {
        Binding(
            get: { model.googleEnabled },
            set: { value in Task { await model.setGoogleEnabled(value) } }
        )
    }
}

// MARK: - Computer Use

private struct ComputerUseSettingsView: View {
    @Environment(AppModel.self) private var model
    var onOpenSession: (() -> Void)? = nil
    @State private var startingHelp = false
    @State private var checkingStatus = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.five) {
                enableSection
                hostStatusSection
                if let error = model.settingsError {
                    MiloErrorPill(text: error)
                }
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.vertical, MiloTheme.Space.four)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
        }
        .miloWallpaperBackground()
        .navigationTitle("Computer Use")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: model.accountDisplay) {
            await model.ensureSettingsLoaded()
        }
    }

    private var enableSection: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            Toggle(isOn: enabled) {
                Text("Enable Computer Use")
                    .font(MiloTheme.Text.body)
                    .foregroundStyle(MiloTheme.foreground)
            }
            .tint(MiloTheme.accent)
            .padding(.horizontal, MiloTheme.Space.four)
            .padding(.vertical, MiloTheme.Space.three)
            .miloGlassCard(radius: MiloTheme.Radius.xl)

            Text("Restart Milo to apply Computer Use enablement changes. In Ask and Auto modes, approval covers observing one window for the current turn and each action asks separately; Unrestricted mode runs both without prompting.")
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.muted)
                .padding(.horizontal, MiloTheme.Space.two)
        }
    }

    private var hostStatusSection: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
            Text("Host status")
                .font(MiloTheme.Text.small.weight(.semibold))
                .foregroundStyle(MiloTheme.muted)
                .padding(.horizontal, MiloTheme.Space.two)

            if let status = model.computerStatus {
                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    HStack(spacing: MiloTheme.Space.two) {
                        Text("Backend")
                            .font(MiloTheme.Text.base.weight(.medium))
                            .foregroundStyle(MiloTheme.mutedStrong)
                        Spacer(minLength: MiloTheme.Space.two)
                        backendBadge(ready: status.available)
                    }

                    Text(status.summary)
                        .font(MiloTheme.Text.body)
                        .foregroundStyle(MiloTheme.foreground)
                        .fixedSize(horizontal: false, vertical: true)

                    if let reason = status.reason, !status.available {
                        Text(reason)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.mutedStrong)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if !status.limitations.isEmpty {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                            ForEach(status.limitations, id: \.self) { limitation in
                                Text(limitation)
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.mutedStrong)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(MiloTheme.Space.four)
                .miloGlassCard(radius: MiloTheme.Radius.xl)

                GlassEffectContainer(spacing: MiloTheme.Space.three) {
                    VStack(spacing: MiloTheme.Space.three) {
                        if let help = status.setupHelp {
                            MiloWideButton(
                                title: startingHelp ? "Opening…" : help.label,
                                systemImage: startingHelp ? nil : "sparkles",
                                primary: true,
                                busy: startingHelp
                            ) {
                                guard !startingHelp, !checkingStatus else { return }
                                startingHelp = true
                                Task {
                                    defer { startingHelp = false }
                                    if await model.startSessionWithPrompt(help.prompt) {
                                        onOpenSession?()
                                    }
                                }
                            }
                        }

                        MiloWideButton(
                            title: checkingStatus ? "Checking…" : "Check status",
                            systemImage: checkingStatus ? nil : "arrow.clockwise",
                            busy: checkingStatus
                        ) {
                            guard !checkingStatus, !startingHelp else { return }
                            checkingStatus = true
                            Task {
                                defer { checkingStatus = false }
                                await model.checkComputerStatus()
                            }
                        }
                    }
                }
            } else {
                Text("Run a status check to inspect the host backend, screen capture, AT-SPI, and Hyprland plugin.")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.mutedStrong)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(MiloTheme.Space.four)
                    .miloGlassCard(radius: MiloTheme.Radius.xl)

                MiloWideButton(
                    title: checkingStatus ? "Checking…" : "Check status",
                    systemImage: checkingStatus ? nil : "arrow.clockwise",
                    busy: checkingStatus
                ) {
                    guard !checkingStatus else { return }
                    checkingStatus = true
                    Task {
                        defer { checkingStatus = false }
                        await model.checkComputerStatus()
                    }
                }
            }
        }
    }

    private func backendBadge(ready: Bool) -> some View {
        let tone = ready ? MiloTheme.success : MiloTheme.danger
        return HStack(spacing: MiloTheme.Space.one) {
            Circle()
                .fill(tone)
                .frame(width: 7, height: 7)
            Text(ready ? "Ready" : "Unavailable")
                .font(MiloTheme.Text.small.weight(.semibold))
                .foregroundStyle(tone)
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.vertical, MiloTheme.Space.one)
        .background(tone.opacity(0.14), in: Capsule())
    }

    private var enabled: Binding<Bool> {
        Binding(
            get: { model.computerEnabled },
            set: { value in Task { await model.setComputerEnabled(value) } }
        )
    }
}

// MARK: - Browser

private struct BrowserSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var chromePath = ""
    @State private var profileDir = ""
    @State private var cdpUrl = ""
    @State private var extensionBrowser = "firefox"

    var body: some View {
        List {
            Section {
                Toggle("Enable the browser", isOn: enabled)
                Picker("Engine", selection: engine) {
                    Text("Chromium").tag("chromium")
                    Text("Blood Browser (experimental)").tag("blood")
                }
                .disabled(!model.browserEnabled)
                Toggle("Run without a visible window", isOn: isBlood ? .constant(true) : headless)
                    .disabled(!model.browserEnabled || isBlood)
            } footer: {
                Text(
                    isBlood
                        ? "Blood Browser is experimental, headless-only, and uses unaudited TLS — avoid sensitive logins. Restart Milo to apply changes."
                        : "Restart Milo to apply browser enablement changes."
                )
            }

            Section {
                if let guide = model.extensionGuide {
                    if let status = guide.status {
                        HStack {
                            Text("Status")
                            Spacer()
                            Text(status.displayLabel)
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }

                    if let updateVersion = guide.updateVersion {
                        HStack {
                            Text("Update available")
                            Spacer()
                            Text("Milo Browser Bridge \(updateVersion)")
                                .foregroundStyle(MiloTheme.muted)
                        }
                        Text(
                            guide.updateBrowser == "chromium"
                                ? "Reload the extension in chrome://extensions on your computer."
                                : "Update in Milo Web on your computer."
                        )
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                    }

                    if !model.browserEnabled, let prerequisite = guide.prerequisite {
                        Text(prerequisite)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }

                    if guide.status?.state == "lent", let host = guide.status?.host, !host.isEmpty {
                        Text("Active on \(host).")
                            .font(MiloTheme.Text.small)
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text("1  \(guide.steps.first(where: { $0.id == "install" })?.label ?? "Install the extension")")
                            .font(MiloTheme.Text.body.weight(.medium))

                        if let folder = guide.folder {
                            Picker("Desktop browser", selection: $extensionBrowser) {
                                Text("Firefox").tag("firefox")
                                Text("Chromium").tag("chromium")
                            }
                            .pickerStyle(.segmented)

                            Text(extensionBrowser == "firefox" ? guide.firefox : guide.chromium)
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                                .textSelection(.enabled)

                            Text(extensionBrowser == "firefox" ? (guide.firefoxXpiPath ?? folder) : folder)
                                .font(MiloTheme.Text.small)
                                .monospaced()
                                .textSelection(.enabled)

                            if extensionBrowser == "firefox", let note = guide.firefoxNote {
                                Text(note)
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.muted)
                            }
                        } else {
                            Text(guide.missing ?? "Extension missing. Run milo update on the computer running Milo.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }
                    .padding(.vertical, 4)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("2  \(guide.steps.first(where: { $0.id == "connect" })?.label ?? "Connect to Milo")")
                            .font(MiloTheme.Text.body.weight(.medium))
                        Text("Open Milo Browser Bridge on your computer. Copy the Web token from Milo on the desktop, paste it into Connection settings, and choose Save & connect.")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                        Text(guide.address)
                            .font(MiloTheme.Text.small)
                            .monospaced()
                            .textSelection(.enabled)
                    }
                    .padding(.vertical, 4)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("3  \(guide.steps.first(where: { $0.id == "lend" })?.label ?? "Use your signed-in browser")")
                            .font(MiloTheme.Text.body.weight(.medium))
                        Text(guide.steps.first(where: { $0.id == "lend" })?.text ?? "Choose Use this tab in the extension.")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                    .padding(.vertical, 4)
                } else {
                    Text("Update Milo on your computer to set up the browser extension.")
                }
            } header: {
                Text("Browser extension")
            } footer: {
                Text(model.extensionGuide?.accessHelp ?? "Pause the extension to stop access.")
            }

            Section {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Browser binary")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                    TextField("auto — the first one found", text: $chromePath)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onSubmit {
                            Task { await model.setBrowserChromePath(chromePath) }
                        }
                }
                VStack(alignment: .leading, spacing: 4) {
                    if let help = model.extensionGuide?.profileHelp { Text(help).font(MiloTheme.Text.small) }
                    Text("Profile directory")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                    TextField("its own profile", text: $profileDir)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onSubmit {
                            Task { await model.setBrowserProfileDir(profileDir) }
                        }
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Attach to (CDP URL)")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                    TextField("host:port", text: $cdpUrl)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onSubmit {
                            Task { await model.setBrowserCdpUrl(cdpUrl) }
                        }
                }
                Stepper(
                    "Page snapshots kept: \(model.browserKeepSnapshots)",
                    value: keepSnapshots,
                    in: 0...50
                )
            } header: {
                Text("Configuration")
            } footer: {
                Text("Attach to a browser already running with remote debugging, or leave empty so Milo starts its own.")
            }

            Section("Setup") {
                Button("Find browsers") {
                    Task { await model.findBrowsers() }
                }
                .disabled(!model.browserEnabled || isBlood)

                if isBlood {
                    Button("Install Blood Browser") {
                        Task { await model.runSetupJob(kind: "browser-install", extra: ["engine": "blood"]) }
                    }
                    .disabled(model.setupJob?.status == "running" || !model.browserEnabled)
                } else {
                    Button("Download Chrome for Testing") {
                        Task { await model.runSetupJob(kind: "browser-install", extra: ["engine": "chromium"]) }
                    }
                    .disabled(model.setupJob?.status == "running" || !model.browserEnabled)
                }

                Button("Find profiles") {
                    Task { await model.findProfiles() }
                }
                .disabled(!model.browserEnabled || isBlood)
            }

            if let browsers = model.detectedBrowsers {
                Section("Detected browsers") {
                    if browsers.isEmpty {
                        Text("No browser found on the host machine.")
                            .foregroundStyle(MiloTheme.muted)
                    } else {
                        ForEach(browsers) { browser in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(browser.version.map { "\(browser.name) · \($0)" } ?? browser.name)
                                        .font(MiloTheme.Text.body)
                                    Text(browser.path)
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.muted)
                                }
                                Spacer()
                                Button("Use") {
                                    chromePath = browser.path
                                    Task { await model.setBrowserChromePath(browser.path) }
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                    }
                }
            }

            if let profiles = model.detectedProfiles {
                Section("Detected profiles") {
                    if profiles.isEmpty {
                        Text("No browser profiles found.")
                            .foregroundStyle(MiloTheme.muted)
                    } else {
                        ForEach(profiles) { profile in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(profile.browserName)
                                        .font(MiloTheme.Text.body)
                                    Text(profile.profileDir)
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.muted)
                                }
                                Spacer()
                                Button("Copy into Milo") {
                                    Task {
                                        await model.runSetupJob(
                                            kind: "profile-copy",
                                            extra: ["id": profile.browserId, "dir": profile.profileDir]
                                        )
                                    }
                                }
                                .buttonStyle(.borderless)
                                .disabled(model.setupJob?.status == "running")
                            }
                        }
                    }
                }
            }

            SetupJobSection()
            SettingsErrorSection()
        }
        .navigationTitle("Browser")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { syncFields() }
        .onChange(of: model.browserChromePath) { _, _ in syncFields() }
        .onChange(of: model.browserProfileDir) { _, _ in syncFields() }
        .onChange(of: model.browserCdpUrl) { _, _ in syncFields() }
        .onDisappear { commitFields() }
    }

    private var isBlood: Bool {
        model.browserEngine == "blood"
    }

    private var enabled: Binding<Bool> {
        Binding(
            get: { model.browserEnabled },
            set: { value in Task { await model.setBrowserEnabled(value) } }
        )
    }

    private var engine: Binding<String> {
        Binding(
            get: { model.browserEngine },
            set: { value in Task { await model.setBrowserEngine(value) } }
        )
    }

    private var headless: Binding<Bool> {
        Binding(
            get: { model.browserHeadless },
            set: { value in Task { await model.setBrowserHeadless(value) } }
        )
    }

    private var keepSnapshots: Binding<Int> {
        Binding(
            get: { model.browserKeepSnapshots },
            set: { value in Task { await model.setBrowserKeepSnapshots(value) } }
        )
    }

    private func syncFields() {
        chromePath = model.browserChromePath ?? ""
        profileDir = model.browserProfileDir ?? ""
        cdpUrl = model.browserCdpUrl ?? ""
    }

    private func commitFields() {
        if chromePath != (model.browserChromePath ?? "") {
            let next = chromePath
            Task { await model.setBrowserChromePath(next) }
        }
        if profileDir != (model.browserProfileDir ?? "") {
            let next = profileDir
            Task { await model.setBrowserProfileDir(next) }
        }
        if cdpUrl != (model.browserCdpUrl ?? "") {
            let next = cdpUrl
            Task { await model.setBrowserCdpUrl(next) }
        }
    }
}

// MARK: - MCP servers

private struct McpSettingsView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            if let error = model.mcpReport?.error {
                Section {
                    Text("mcp.json could not be read: \(error)")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.danger)
                }
            }

            Section {
                let servers = model.mcpReport?.servers ?? []
                if servers.isEmpty {
                    Text("No MCP servers configured.")
                        .foregroundStyle(MiloTheme.muted)
                } else {
                    ForEach(servers) { server in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(server.name)
                                    .font(MiloTheme.Text.body)
                                Spacer()
                                if server.enabled {
                                    Button("Check") {
                                        Task {
                                            await model.runSetupJob(
                                                kind: "mcp-check",
                                                extra: ["name": server.name]
                                            )
                                        }
                                    }
                                    .font(MiloTheme.Text.small)
                                    .buttonStyle(.borderless)
                                    .disabled(model.setupJob?.status == "running")
                                }
                                Button(server.enabled ? "Disable" : "Enable") {
                                    Task { await model.toggleMcpServer(server.name, enabled: !server.enabled) }
                                }
                                .font(MiloTheme.Text.small)
                                .buttonStyle(.borderless)
                            }
                            Text("\(server.command) · \(describe(server))")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                            if !server.readOnly.isEmpty {
                                Text("Always allowed: \(server.readOnly.joined(separator: ", "))")
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.muted)
                            }
                            if let serverError = server.error {
                                Text(serverError)
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.danger)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            } header: {
                Text("Servers")
            } footer: {
                if let file = model.mcpReport?.file, !file.isEmpty {
                    Text("Configured in \(file).")
                }
            }

            Section {
                Button("Re-read mcp.json") {
                    Task { await model.reloadMcp() }
                }
            }

            SetupJobSection()
            SettingsErrorSection()
        }
        .navigationTitle("MCP")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func describe(_ server: McpServer) -> String {
        if !server.enabled { return "Off — its tools are out of the catalog." }
        let tools = "\(server.tools) tool\(server.tools == 1 ? "" : "s")"
        let listed = server.listingAt.map { " · last listed \(RelativeTime.when($0))" } ?? ""
        switch server.state {
        case "ready": return "Connected · \(tools)"
        case "connecting": return "Connecting… · \(tools) so far"
        case "failed": return "Not running · \(tools) from the last listing"
        default:
            return server.listingAt != nil
                ? "\(tools) from the last listing\(listed)"
                : "Not connected yet — Check connects it now."
        }
    }
}

// MARK: - Skills

private struct SkillsSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var source = ""
    @State private var busy = false
    @State private var selectedSkill: SkillSheetSelection?

    var body: some View {
        List {
            Section("Installed") {
                if model.installedSkills.isEmpty {
                    Text("No skills installed.")
                        .foregroundStyle(MiloTheme.muted)
                } else {
                    ForEach(model.installedSkills) { skill in
                        HStack {
                            Button {
                                selectedSkill = SkillSheetSelection(installed: skill)
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(skill.name)
                                        .font(MiloTheme.Text.body)
                                        .foregroundStyle(MiloTheme.foreground)
                                    Text(skill.origin.map { "\(skill.description) · \($0)" } ?? skill.description)
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.muted)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            Button("Remove", role: .destructive) {
                                Task { await model.removeSkill(skill.name) }
                            }
                            .font(MiloTheme.Text.small)
                            .buttonStyle(.borderless)
                        }
                        .padding(.vertical, 2)
                        .swipeActions(edge: .trailing) {
                            Button("Remove", role: .destructive) {
                                Task { await model.removeSkill(skill.name) }
                            }
                        }
                    }
                }
            }

            Section {
                TextField("owner/repo, URL, or path", text: $source)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onChange(of: source) { _, _ in model.clearSkillChoices() }
                Button("Install skill") {
                    Task { await install(skill: nil) }
                }
                .disabled(busy || source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                if let choices = model.skillChoices, !choices.isEmpty {
                    ForEach(choices, id: \.self) { choice in
                        Button("Install \(choice)") {
                            Task { await install(skill: choice) }
                        }
                        .disabled(busy)
                    }
                }
            } header: {
                Text("Add a skill")
            } footer: {
                if model.skillChoices != nil {
                    Text("This repository holds more than one skill. Pick the one to install.")
                }
            }

            Section("Popular skills") {
                if model.popularSkillsLoading && model.popularSkills.isEmpty {
                    Text("Loading…")
                        .foregroundStyle(MiloTheme.muted)
                } else if model.popularSkills.isEmpty {
                    Text("Directory could not be reached.")
                        .foregroundStyle(MiloTheme.muted)
                } else {
                    ForEach(model.popularSkills) { item in
                        let installed = model.installedSkills.contains { $0.name == item.name }
                        HStack {
                            Button {
                                selectedSkill = SkillSheetSelection(popular: item, installed: installed)
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.name)
                                        .font(MiloTheme.Text.body)
                                        .foregroundStyle(MiloTheme.foreground)
                                    Text(popularSubtitle(item))
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.muted)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            MiloIconButton(
                                systemName: installed ? "checkmark" : "plus",
                                size: 13,
                                span: 32,
                                glass: true,
                                disabled: installed || busy
                            ) {
                                Task {
                                    busy = true
                                    defer { busy = false }
                                    _ = await model.installSkill(source: item.source ?? item.repo, skill: item.name)
                                }
                            }
                            .accessibilityLabel(installed ? "Installed" : "Install")
                        }
                    }
                }
            }

            SettingsErrorSection()
        }
        .navigationTitle("Skills")
        .navigationBarTitleDisplayMode(.inline)
        .scrollContentBackground(.hidden)
        .miloWallpaperBackground(grouped: true)
        .task(id: model.accountDisplay) {
            await model.ensureSettingsLoaded()
            await model.loadPopularSkills()
        }
        .sheet(item: $selectedSkill) { selection in
            SkillDetailSheet(selection: selection) { updated in
                selectedSkill = updated
            }
        }
    }

    private func install(skill: String?) async {
        busy = true
        defer { busy = false }
        if await model.installSkill(source: source, skill: skill) {
            source = ""
        }
    }

    private func popularSubtitle(_ item: PopularSkill) -> String {
        var parts = [item.repo]
        if let installs = item.installs, !installs.isEmpty {
            parts.append("\(installs) installs")
        }
        if let description = item.description, !description.isEmpty {
            parts.append(description)
        }
        return parts.joined(separator: " · ")
    }
}

// MARK: - Permissions

private struct PermissionsSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var allowText = ""
    @State private var denyText = ""
    @State private var classifierModel = ""
    @State private var classifierUrl = ""
    @FocusState private var field: Field?

    private enum Field: Hashable { case allow, deny, model, url }

    var body: some View {
        List {
            Section {
                Picker("Mode", selection: mode) {
                    ForEach(model.permissionModes, id: \.self) { value in
                        Text(SettingsWording.of(value)).tag(value)
                    }
                }
            } footer: {
                Text(model.permissionMode == "yolo"
                    ? "Nothing asks before it runs."
                    : "A tool that can change something waits for you.")
            }

            Section {
                HStack {
                    Text("Always allowed")
                    Spacer()
                    TextField("None", text: $allowText)
                        .multilineTextAlignment(.trailing)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($field, equals: .allow)
                        .onSubmit { field = nil }
                }
                HStack {
                    Text("Blocked")
                    Spacer()
                    TextField("None", text: $denyText)
                        .multilineTextAlignment(.trailing)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($field, equals: .deny)
                        .onSubmit { field = nil }
                }
            } footer: {
                // Both lists in one line, said once: commas, and which one wins.
                Text("Comma-separated tool names. An allowed tool is never asked about; a blocked one never runs — unless the mode is YOLO.")
            }

            Section {
                Stepper(value: threshold, in: 0...1, step: 0.05) {
                    LabeledContent("Threshold", value: String(format: "%.2f", model.permissions.jevThreshold))
                }
            } header: {
                Text("Reviewer")
            } footer: {
                Text("Danger score the reviewer tolerates: below it the tool runs, at or above it asks.")
            }

            Section {
                Picker("Backend", selection: backend) {
                    ForEach(model.classifierBackends, id: \.self) { value in
                        Text(SettingsWording.classifierBackend(value)).tag(value)
                    }
                }
                HStack {
                    Text("Model")
                    Spacer()
                    TextField("Backend default", text: $classifierModel)
                        .multilineTextAlignment(.trailing)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($field, equals: .model)
                        .onSubmit { field = nil }
                }
                HStack {
                    Text("URL")
                    Spacer()
                    TextField("Backend default", text: $classifierUrl)
                        .multilineTextAlignment(.trailing)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($field, equals: .url)
                        .onSubmit { field = nil }
                }
            } footer: {
                Text("The decision model a review is asked of. Applies on the next start.")
            }

            if let missing = model.missingCredential("classifier") {
                Section {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.warning)
                                .accessibilityLabel("Missing credential")
                            Text(missing.reason ?? "Reviewer model is missing its credential.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.foreground)
                        }
                    }
                    if missing.env != nil, missing.provider != "custom" {
                        NavigationLink {
                            ApiKeysSettingsView()
                        } label: {
                            Text("Add API key")
                        }
                    }
                }
            }

            SettingsErrorSection()
        }
        .navigationTitle("Permissions")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { field = nil }
            }
        }
        .onAppear { syncFields() }
        .onChange(of: model.permissions) { _, _ in if field == nil { syncFields() } }
        .onChange(of: model.classifier) { _, _ in if field == nil { syncFields() } }
        .onChange(of: field) { _, next in if next == nil { commitFields() } }
        .onDisappear { commitFields() }
    }

    private var mode: Binding<String> {
        Binding(
            get: { model.permissions.mode },
            set: { value in Task { await model.setPermissions { $0.mode = value } } }
        )
    }

    private var backend: Binding<String> {
        Binding(
            get: { model.classifier.backend },
            set: { value in Task { await model.setClassifier { $0.backend = value } } }
        )
    }

    /// Kept on the reviewer's own fifth, so a gesture never lands on 0.3500000000000001.
    private var threshold: Binding<Double> {
        Binding(
            get: { model.permissions.jevThreshold },
            set: { value in
                let stepped = min(1, max(0, (value * 20).rounded() / 20))
                Task { await model.setPermissions { $0.jevThreshold = stepped } }
            }
        )
    }

    private func syncFields() {
        allowText = model.permissions.allow.joined(separator: ", ")
        denyText = model.permissions.deny.joined(separator: ", ")
        classifierModel = model.classifier.model ?? ""
        classifierUrl = model.classifier.url ?? ""
    }

    private func commitFields() {
        let allow = splitNames(allowText)
        let deny = splitNames(denyText)
        let nextModel = trimmedOrNil(classifierModel)
        let nextUrl = trimmedOrNil(classifierUrl)
        Task {
            if allow != model.permissions.allow || deny != model.permissions.deny {
                await model.setPermissions { next in
                    next.allow = allow
                    next.deny = deny
                }
            }
            if nextModel != model.classifier.model || nextUrl != model.classifier.url {
                await model.setClassifier { next in
                    next.model = nextModel
                    next.url = nextUrl
                }
            }
            await MainActor.run { if field == nil { syncFields() } }
        }
    }
}

// MARK: - API keys

/**
 The four groups the keys screen lists, and the ids each one holds — the browser's own
 grouping, so a key sits under the same heading on both surfaces.
 */
private enum KeyGroup: String, CaseIterable {
    case providers, audio, search, gateways

    var title: String {
        switch self {
        case .providers: return "Providers"
        case .audio: return "Audio"
        case .search: return "Web search"
        case .gateways: return "Gateways"
        }
    }

    var footer: String {
        switch self {
        case .providers: return "Keys are stored on the machine that runs Milo. This screen only reads whether one is set."
        case .audio: return "Groq's Whisper key, used for audio transcription."
        case .search: return "The key for each search service."
        case .gateways: return "The bot token for each channel; whether a channel runs is under Gateways."
        }
    }

    func ids(
        presets: [SettingsOverview.Preset],
        providerEntries: [String: SettingsOverview.ProviderConfig],
        auth: SettingsOverview.Auth?
    ) -> [String] {
        switch self {
        case .providers:
            // A signed-in provider has no key to paste, so it is not listed here —
            // even when an older daemon omits the `oauth` marker.
            var ids = presets.filter { $0.oauth == nil && $0.id != "chatgpt" }.map(\.id).filter { !$0.isEmpty && $0 != "groq" }
            let signedIn = Set(presets.filter { $0.oauth != nil || $0.id == "chatgpt" }.map(\.id))
            for (id, entry) in providerEntries where id != "groq" && entry.keyless != true && entry.oauth == nil && !signedIn.contains(id) && !ids.contains(id) {
                ids.append(id)
            }
            for id in auth.map({ Array($0.providers.keys) }) ?? [] where id != "groq" && !signedIn.contains(id) && !ids.contains(id) {
                ids.append(id)
            }
            return ids
        case .audio: return ["groq"]
        case .search: return ["tavily", "exa", "parallel"]
        case .gateways: return ["telegram", "discord", "web"]
        }
    }

    func state(_ auth: SettingsOverview.Auth?, id: String) -> SettingsOverview.SecretState? {
        switch self {
        case .providers: return auth?.providers[id]
        case .audio: return auth?.audio[id]
        case .search: return auth?.search[id]
        case .gateways: return auth?.gateways[id]
        }
    }
}

private struct ApiKeysSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var editing: String?
    @State private var draft = ""
    @State private var labelDraft = ""
    @State private var busy = false
    @State private var removingKey: (group: KeyGroup, id: String, name: String)?
    @FocusState private var typing: Bool

    var body: some View {
        List {
            ForEach(KeyGroup.allCases, id: \.self) { group in
                Section {
                    let ids = ordered(group)
                    if ids.isEmpty {
                        Text("No provider to list yet.")
                            .foregroundStyle(MiloTheme.muted)
                    } else {
                        ForEach(ids, id: \.self) { id in
                            row(group: group, id: id)
                        }
                    }
                } header: {
                    Text(group.title)
                } footer: {
                    Text(group.footer)
                }
            }
            SettingsErrorSection()
        }
        .navigationTitle("API keys")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog(
            "Remove the \(removingKey?.name ?? "API") key?",
            isPresented: Binding(get: { removingKey != nil }, set: { if !$0 { removingKey = nil } }),
            titleVisibility: .visible
        ) {
            Button("Remove key", role: .destructive) {
                if let target = removingKey {
                    removingKey = nil
                    removeKey(group: target.group, id: target.id)
                }
            }
        }
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                // The keyboard goes away; what was typed stays, so Save is still the one
                // thing that writes it.
                Button("Done") { typing = false }
            }
        }
    }

    /// Configured keys first, as the browser lists them, and the rest in the order the
    /// daemon offered — a list that reorders only when a key is actually added.
    private func ordered(_ group: KeyGroup) -> [String] {
        let ids = group.ids(presets: model.presets, providerEntries: model.providerEntries, auth: model.auth)
        let configured = ids.filter { group.state(model.auth, id: $0)?.set == true }
        return configured + ids.filter { group.state(model.auth, id: $0)?.set != true }
    }

    private func name(group: KeyGroup, id: String) -> String {
        guard group == .providers else { return SettingsWording.of(id) }
        return model.providerEntries[id]?.name ?? model.presets.first { $0.id == id }?.name ?? id
    }

    @ViewBuilder
    private func row(group: KeyGroup, id: String) -> some View {
        let state = group.state(model.auth, id: id)
        let configured = state?.set == true
        let slot = "\(group.rawValue):\(id)"
        let open = editing == slot
        let accounts = group == .providers ? (model.providerAccounts[id] ?? []) : []
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                if group == .providers {
                    ProviderMark(id: id, size: 24)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(name(group: group, id: id))
                        .font(MiloTheme.Text.body)
                    Text(
                        group == .providers && accounts.count > 1
                            ? "\(accounts.count) accounts"
                            : (configured ? (state?.masked ?? "Set") : "Not set")
                    )
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                    if group == .search,
                       let note = model.searchProviderOptions.first(where: { $0.id == id })?.note,
                       !note.isEmpty {
                        Text(note)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                }
                Spacer()
                keyActions(group: group, id: id, configured: configured, open: open)
            }
            if group == .providers, !accounts.isEmpty {
                VStack(spacing: 6) {
                    ForEach(accounts) { account in
                        ProviderAccountRow(
                            title: account.label,
                            subtitle: accountSubtitle(detail: account.detail, active: account.active),
                            active: account.active,
                            actionTitle: "Remove",
                            actionAccessibilityLabel: "Remove \(account.label)",
                            busy: busy,
                            onSelect: {
                                guard !account.active, !busy else { return }
                                busy = true
                                Task {
                                    await model.switchProviderAccount(providerId: id, accountId: account.id)
                                    busy = false
                                }
                            },
                            onAction: {
                                guard !busy else { return }
                                busy = true
                                Task {
                                    await model.removeProviderAccount(providerId: id, accountId: account.id)
                                    busy = false
                                }
                            }
                        )
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.sm))
                    }
                }
            }
            if open {
                if group == .providers {
                    TextField(accounts.isEmpty ? "Default" : "Label (e.g. Work)", text: $labelDraft)
                        .textInputAutocapitalization(.words)
                        .focused($typing)
                }
                SecureField("API key", text: $draft)
                    .textContentType(.password)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($typing)
                HStack {
                    Spacer()
                    Button("Save") {
                        busy = true
                        Task {
                            let saved: Bool
                            if group == .providers {
                                let label = labelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                                saved = await model.addProviderAccount(
                                    providerId: id,
                                    label: label.isEmpty ? (accounts.isEmpty ? "Default" : "Account") : label,
                                    apiKey: draft
                                )
                            } else {
                                saved = await model.saveSecret(group: group.rawValue, id: id, value: draft)
                            }
                            busy = false
                            if saved { closeEditor() }
                        }
                    }
                    .font(MiloTheme.Text.small)
                    .buttonStyle(.borderless)
                    .disabled(busy || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .padding(.vertical, 2)
    }

    /// One control at the row's trailing end, whatever the key's state: add when
    /// there is nothing, actions when there is, cancel while it is being edited.
    @ViewBuilder
    private func keyActions(group: KeyGroup, id: String, configured: Bool, open: Bool) -> some View {
        if open {
            MiloIconButton(systemName: "xmark", size: 13, span: 32) {
                closeEditor()
            }
            .accessibilityLabel("Cancel")
        } else if group == .providers {
            MiloIconButton(systemName: "plus", size: 13, span: 32, disabled: busy) {
                beginEditing(group: group, id: id, defaultLabel: (model.providerAccounts[id] ?? []).isEmpty ? "Default" : "")
            }
            .accessibilityLabel("Add account")
        } else if configured {
            Menu {
                menuItem("Replace key", "key") {
                    beginEditing(group: group, id: id)
                }
                Button(role: .destructive) {
                    removingKey = (group, id, name(group: group, id: id))
                } label: {
                    Label("Remove key", systemImage: "trash")
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(MiloTheme.foreground)
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(MiloTheme.surface))
            }
            .buttonStyle(PressableStyle())
            .disabled(busy)
            .opacity(busy ? 0.35 : 1)
            .accessibilityLabel("Key actions")
        } else {
            MiloIconButton(systemName: "plus", size: 13, span: 32, disabled: busy) {
                beginEditing(group: group, id: id)
            }
            .accessibilityLabel("Add key")
        }
    }

    private func beginEditing(group: KeyGroup, id: String, defaultLabel: String = "") {
        editing = "\(group.rawValue):\(id)"
        draft = ""
        labelDraft = defaultLabel
        typing = true
    }

    private func removeKey(group: KeyGroup, id: String) {
        busy = true
        Task {
            await model.removeSecret(group: group.rawValue, id: id)
            busy = false
        }
    }

    private func closeEditor() {
        editing = nil
        draft = ""
        labelDraft = ""
        typing = false
    }
}

// MARK: - Gateways

private struct GatewaysSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var drafts: [String: String] = [:]
    @FocusState private var focused: String?

    private let names = ["telegram", "discord"]

    var body: some View {
        List {
            ForEach(names, id: \.self) { name in
                Section {
                    Toggle("Enable \(SettingsWording.of(name))", isOn: enabled(name))
                    if model.gateways[name]?.enabled == true,
                       model.missingCredential("gateway:\(name)") != nil
                        || (model.credentials.allSatisfy({ $0.id != "gateway:\(name)" }) && model.auth?.gateways[name]?.set != true) {
                        NavigationLink {
                            ApiKeysSettingsView()
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.warning)
                                    .accessibilityLabel("Missing token")
                                Text("Add \(SettingsWording.of(name)) bot token")
                            }
                        }
                    }
                    HStack {
                        Text("Allowed people")
                        Spacer()
                        TextField("Anyone", text: text(name))
                            .multilineTextAlignment(.trailing)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($focused, equals: name)
                            .onSubmit {
                                focused = nil
                                commit(name)
                            }
                    }
                } footer: {
                    Text("Leave empty to allow anyone who finds the bot.")
                }
            }
            SettingsErrorSection()
        }
        .navigationTitle("Gateways")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { focused = nil }
            }
        }
        .onAppear { for name in names { sync(name) } }
        .onChange(of: focused) { _, next in
            // The field that lost focus writes what it holds, then reads the daemon's own
            // answer back — a refused list returns the stored one instead of a list that
            // was never kept on screen.
            guard next == nil else { return }
            for name in names { commit(name) }
        }
        .onChange(of: model.gateways) { _, _ in
            guard focused == nil else { return }
            for name in names { sync(name) }
        }
        .onDisappear {
            for name in names { commit(name) }
        }
    }

    private func enabled(_ name: String) -> Binding<Bool> {
        Binding(
            get: { model.gateways[name]?.enabled ?? false },
            set: { on in
                // Whatever is in the field goes with it, so a list typed just before the
                // switch is not left to be written by a later commit over the top of it.
                let list = drafts[name].map(splitNames) ?? (model.gateways[name]?.allowlist ?? [])
                Task { await model.setGateway(name, enabled: on, allowlist: list) }
            }
        )
    }

    private func text(_ name: String) -> Binding<String> {
        Binding(
            get: { drafts[name] ?? "" },
            set: { drafts[name] = $0 }
        )
    }

    private func sync(_ name: String) {
        drafts[name] = (model.gateways[name]?.allowlist ?? []).joined(separator: ", ")
    }

    private func commit(_ name: String) {
        let next = splitNames(drafts[name] ?? "")
        let current = model.gateways[name] ?? AppModel.GatewaySettings()
        guard next != current.allowlist else { return }
        Task {
            let written = await model.setGateway(name, enabled: current.enabled, allowlist: next)
            await MainActor.run {
                if !written || focused != name { sync(name) }
            }
        }
    }
}

// MARK: - Web

private struct WebSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var host = ""
    @State private var port = ""
    @State private var tokenDraft = ""
    @State private var tokenBusy = false
    @State private var revealedToken: String?
    @State private var copiedToken = false
    @FocusState private var field: Field?

    private enum Field: Hashable { case host, port, token }

    var body: some View {
        List {
            Section {
                Toggle("Serve it with milo serve", isOn: enabled)
            }

            Section {
                HStack {
                    Text("Bind address")
                    Spacer()
                    TextField("127.0.0.1", text: $host)
                        .multilineTextAlignment(.trailing)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($field, equals: .host)
                        .onSubmit { field = nil }
                }
                HStack {
                    Text("Port")
                    Spacer()
                    TextField("7717", text: $port)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .focused($field, equals: .port)
                }
            } header: {
                Text("Address")
            } footer: {
                Text("Read when milo serve starts. Anything but loopback is reachable from the network — the token is then the only thing between a stranger and this install.")
            }

            Section {
                let state = model.auth?.gateways["web"]
                let configured = state?.set == true
                let sourceLabel: String = switch model.webToken?.source {
                case "saved": model.webToken?.masked ?? state?.masked ?? "Saved"
                case "env": "MILO_WEB_TOKEN"
                default: configured ? (state?.masked ?? "Saved") : "Random per run"
                }
                let hasActiveToken = !(model.webToken?.masked.isEmpty ?? true) || configured
                HStack {
                    Text("Web token")
                    Spacer()
                    Text(sourceLabel)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(configured ? MiloTheme.foreground : MiloTheme.muted)
                }
                if let revealedToken {
                    Text(revealedToken)
                        .font(MiloTheme.Text.mono)
                        .foregroundStyle(MiloTheme.foreground)
                        .textSelection(.enabled)
                }
                if hasActiveToken {
                    HStack {
                        Button(revealedToken == nil ? "Show" : "Hide") {
                            if revealedToken != nil {
                                revealedToken = nil
                            } else {
                                Task {
                                    tokenBusy = true
                                    defer { tokenBusy = false }
                                    revealedToken = await model.readWebToken()
                                }
                            }
                        }
                        .disabled(tokenBusy)
                        Spacer()
                        Button(copiedToken ? "Copied" : "Copy") {
                            Task {
                                tokenBusy = true
                                defer { tokenBusy = false }
                                let value: String?
                                if let revealedToken {
                                    value = revealedToken
                                } else {
                                    value = await model.readWebToken()
                                }
                                if let value, !value.isEmpty {
                                    UIPasteboard.general.string = value
                                    copiedToken = true
                                    try? await Task.sleep(for: .seconds(1.5))
                                    copiedToken = false
                                }
                            }
                        }
                        .disabled(tokenBusy)
                    }
                }
                TextField("Paste or generate a token", text: $tokenDraft)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($field, equals: .token)
                HStack {
                    Button("Generate") {
                        tokenDraft = (0..<24).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
                    }
                    .disabled(tokenBusy)
                    Spacer()
                    if configured {
                        Button("Clear", role: .destructive) {
                            Task {
                                tokenBusy = true
                                defer { tokenBusy = false }
                                await model.removeSecret(group: "gateways", id: "web")
                                revealedToken = nil
                                tokenDraft = ""
                            }
                        }
                        .disabled(tokenBusy)
                    }
                    Button("Save") {
                        let value = tokenDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !value.isEmpty else { return }
                        Task {
                            tokenBusy = true
                            defer { tokenBusy = false }
                            if await model.saveSecret(group: "gateways", id: "web", value: value) {
                                revealedToken = value
                                tokenDraft = ""
                                field = nil
                            }
                        }
                    }
                    .disabled(tokenBusy || tokenDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            } header: {
                Text("Persistent token")
            } footer: {
                Text("Stored in auth.json (gateways.web) or MILO_WEB_TOKEN. Changes take effect immediately; when unset, milo serve generates a fresh token on each run.")
            }

            SettingsErrorSection()
        }
        .navigationTitle("Web")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { field = nil }
            }
        }
        .onAppear { sync() }
        .onChange(of: model.web) { _, _ in if field == nil { sync() } }
        .onChange(of: field) { _, next in if next == nil { commit() } }
        .onDisappear { commit() }
    }

    private var enabled: Binding<Bool> {
        Binding(
            get: { model.web.enabled },
            set: { value in Task { await model.setWebEnabled(value) } }
        )
    }

    private func sync() {
        host = model.web.host
        port = String(model.web.port)
    }

    /// The two fields are committed in order, and the screen then reads the daemon's own
    /// answer back: a blank address or a port outside the range comes back refused, and
    /// the field shows what is really configured rather than what was typed.
    private func commit() {
        let nextHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let nextPort = Int(port.trimmingCharacters(in: .whitespacesAndNewlines))
        let hostChanged = nextHost != model.web.host
        let portChanged = nextPort != nil && nextPort != model.web.port
        guard hostChanged || portChanged else {
            if field == nil { sync() }
            return
        }
        Task {
            if hostChanged { await model.setWebHost(nextHost) }
            if let nextPort, portChanged { await model.setWebPort(nextPort) }
            await MainActor.run { if field == nil { sync() } }
        }
    }
}

// MARK: - Sessions

private struct SessionsSettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var sessionsText = ""
    @State private var budgetText = ""
    @State private var windowText = ""
    @State private var titleModelText = ""
    @FocusState private var field: Field?

    private enum Field: Hashable { case sessions, budget, window, titleModel }

    var body: some View {
        List {
            Section {
                Stepper(
                    "Compact at \(Int((model.transcript.compactAt * 100).rounded()))% of the context",
                    value: compactPercent,
                    in: 1...95,
                    step: 5
                )
                Stepper("Turns kept verbatim: \(model.transcript.keepTurns)", value: keepTurns, in: 1...50)
                Toggle("Compact long sessions automatically", isOn: compaction)
            } header: {
                Text("Compaction")
            } footer: {
                Text("The share of the model's window that triggers a fold. Turns older than the ones kept are summarized.")
            }

            Section {
                Toggle("Name each session from its first turn", isOn: generateTitles)
                HStack {
                    Text("Model that writes the names")
                    Spacer()
                    TextField("Its own model", text: $titleModelText)
                        .multilineTextAlignment(.trailing)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($field, equals: .titleModel)
                        .onSubmit { field = nil }
                }
            } header: {
                Text("Names")
            } footer: {
                Text("One short call after the first turn. Empty uses the session's own model.")
            }

            Section {
                numberRow("Sessions kept", text: $sessionsText, field: .sessions)
                numberRow("Fallback budget (tokens)", text: $budgetText, field: .budget)
                numberRow("Context window (tokens)", text: $windowText, field: .window)
            } header: {
                Text("Storage")
            } footer: {
                Text("How many sessions stay on disk. The fallback budget is used only when the model's window is unknown; the context window overrides the catalog for a model it does not know.")
            }

            SettingsErrorSection()
        }
        .navigationTitle("Sessions")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { field = nil }
            }
        }
        .onAppear { syncFields() }
        .onChange(of: model.transcript) { _, _ in if field == nil { syncFields() } }
        .onChange(of: field) { _, next in if next == nil { commitFields() } }
        .onDisappear { commitFields() }
    }

    private func numberRow(_ label: String, text: Binding<String>, field value: Field) -> some View {
        HStack {
            Text(label)
            Spacer()
            TextField("", text: text)
                .keyboardType(.numberPad)
                .multilineTextAlignment(.trailing)
                .focused($field, equals: value)
        }
    }

    private var compactPercent: Binding<Int> {
        Binding(
            get: { Int((model.transcript.compactAt * 100).rounded()) },
            set: { value in
                let percent = min(95, max(1, value))
                Task { await model.setTranscript { $0.compactAt = Double(percent) / 100 } }
            }
        )
    }

    private var keepTurns: Binding<Int> {
        Binding(
            get: { model.transcript.keepTurns },
            set: { value in Task { await model.setTranscript { $0.keepTurns = max(1, value) } } }
        )
    }

    private var compaction: Binding<Bool> {
        Binding(
            get: { model.transcript.compaction },
            set: { value in Task { await model.setTranscript { $0.compaction = value } } }
        )
    }

    private var generateTitles: Binding<Bool> {
        Binding(
            get: { model.transcript.generateTitles },
            set: { value in Task { await model.setTranscript { $0.generateTitles = value } } }
        )
    }

    private func syncFields() {
        sessionsText = String(model.transcript.maxSessions)
        budgetText = String(model.transcript.maxInputTokens)
        windowText = model.transcript.contextWindow.map(String.init) ?? ""
        titleModelText = model.transcript.titleModel ?? ""
    }

    /// A number that does not parse is left as it was: the field then reads the stored
    /// value back, which is the daemon's answer rather than a silent write of something
    /// nobody typed.
    private func commitFields() {
        let maxSessions = Int(sessionsText.trimmingCharacters(in: .whitespacesAndNewlines))
        let budget = Int(budgetText.trimmingCharacters(in: .whitespacesAndNewlines))
        let window = trimmedOrNil(windowText)
        let titleModel = trimmedOrNil(titleModelText)
        Task {
            await model.setTranscript { next in
                if let maxSessions, maxSessions >= 1 { next.maxSessions = maxSessions }
                if let budget, budget >= 1024 { next.maxInputTokens = budget }
                if window == nil {
                    next.contextWindow = nil
                } else if let parsed = Int(window ?? ""), parsed >= 1024 {
                    next.contextWindow = parsed
                }
                next.titleModel = titleModel
            }
            await MainActor.run { if field == nil { syncFields() } }
        }
    }
}

// MARK: - Shared sections

private struct SetupJobSection: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let job = model.setupJob {
            Section("Job") {
                HStack {
                    Text(job.status == "running" ? "Running…" : job.status == "done" ? "Done" : "Failed")
                        .font(MiloTheme.Text.body)
                    Spacer()
                    if job.status != "running" {
                        Button("Dismiss") { model.dismissSetupJob() }
                            .font(MiloTheme.Text.small)
                            .buttonStyle(.borderless)
                    }
                }
                if !job.lines.isEmpty {
                    Text(job.lines.joined(separator: "\n"))
                        .font(MiloTheme.Text.mono)
                        .foregroundStyle(MiloTheme.muted)
                }
                if let error = job.error {
                    Text(error)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.danger)
                }
            }
        }
    }
}

private struct SettingsErrorSection: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if let error = model.settingsError {
            Section {
                Text(error)
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.danger)
            }
        }
    }
}

/** A comma-separated field as the list it stands for: trimmed, with blanks dropped. */
private func splitNames(_ text: String) -> [String] {
    text.split(separator: ",")
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
}

/** A field that is allowed to be empty, where empty means "the daemon's own default". */
private func trimmedOrNil(_ text: String) -> String? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

/**
 How a bare token reads as a control. The daemon sends the *values* it accepts —
 the set a client may offer — and the words are this surface's. A token this app
 has never seen still shows, capitalised, rather than being dropped from the
 screen because nobody taught the phone about it.
 */
enum SettingsWording {
    static func of(_ value: String) -> String {
        switch value {
        case "yolo": return "YOLO"
        case "name": return "Name only"
        default: return value.prefix(1).uppercased() + String(value.dropFirst())
        }
    }

    static func classifierBackend(_ value: String) -> String {
        switch value {
        case "commandcode": return "Hosted"
        case "openai": return "OpenAI"
        case "openrouter": return "OpenRouter"
        case "ollaya": return "Ollaya"
        case "custom": return "Custom"
        default: return of(value)
        }
    }

    static func searchProvider(_ value: String) -> String {
        switch value {
        case "off": return "Off"
        case "tavily": return "Tavily"
        case "exa": return "Exa"
        case "parallel": return "Parallel"
        default: return of(value)
        }
    }

    static func bytes(_ count: Int) -> String {
        if count < 1024 { return "\(count) B" }
        if count < 1024 * 1024 { return String(format: "%.1f KB", Double(count) / 1024.0) }
        return String(format: "%.1f MB", Double(count) / (1024.0 * 1024.0))
    }
}
