import SwiftUI

/// Hub and pinned-tab Skills surface, matching the workspace glass-card design language.
struct SkillsView: View {
    let embeddedInHub: Bool

    @Environment(AppModel.self) private var model
    @State private var source = ""
    @State private var busy = false
    @State private var selectedSkill: SkillSheetSelection?

    var body: some View {
        Group {
            if embeddedInHub {
                content
            } else {
                NavigationStack {
                    content
                }
            }
        }
    }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.six) {
                heroCard

                if let error = model.settingsError {
                    MiloErrorPill(text: error)
                }

                addSkillSection
                installedSection
                popularSection
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.four)
            .padding(.bottom, MiloTheme.Space.six)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .miloWallpaperBackground()
        .safeAreaInset(edge: .top, spacing: 0) {
            if model.connectionLine != nil {
                ConnectionPill()
                    .padding(.horizontal, MiloTheme.margin)
                    .padding(.bottom, MiloTheme.Space.two)
                    .animation(.smooth(duration: 0.22), value: model.connectionLine)
            }
        }
        .toolbar(embeddedInHub ? .visible : .hidden, for: .navigationBar)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await model.loadSettings()
            await model.loadPopularSkills()
        }
        .task(id: model.accountDisplay) {
            await model.ensureSettingsLoaded()
            await model.loadPopularSkills()
        }
        .onChange(of: model.onlineEpoch) { _, _ in
            Task {
                await model.loadSettings()
                await model.loadPopularSkills()
            }
        }
        .sheet(item: $selectedSkill) { selection in
            SkillDetailSheet(selection: selection) { updated in
                selectedSkill = updated
            }
        }
    }

    private var heroCard: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
            HStack(spacing: MiloTheme.Space.two) {
                Image(systemName: "sparkles")
                    .font(.system(size: 13, weight: .semibold))
                Text("WORKSPACE")
                    .font(MiloTheme.Text.meta.weight(.semibold))
                    .tracking(1.1)
            }
            .foregroundStyle(MiloTheme.accent)

            Text("Skills")
                .font(.largeTitle.weight(.bold))
                .foregroundStyle(MiloTheme.foreground)

            Text("Reusable capabilities Milo can load when a task calls for them.")
                .font(MiloTheme.Text.body)
                .foregroundStyle(MiloTheme.muted)

            Text("\(model.installedSkills.count) installed")
                .font(MiloTheme.Text.small.weight(.medium))
                .foregroundStyle(MiloTheme.foreground)
                .padding(.top, MiloTheme.Space.one)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, MiloTheme.Space.two)
    }

    private var addSkillSection: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
            Text("Add a skill")
                .font(MiloTheme.Text.title)
                .foregroundStyle(MiloTheme.foreground)

            VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                HStack(spacing: MiloTheme.Space.two) {
                    TextField("owner/repo, URL, or path", text: $source)
                        .font(MiloTheme.Text.base)
                        .foregroundStyle(MiloTheme.foreground)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .onChange(of: source) { _, _ in model.clearSkillChoices() }

                    let empty = source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    Button {
                        Task { await install(skill: nil) }
                    } label: {
                        Text(busy ? "Installing…" : "Install")
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(empty || busy ? MiloTheme.muted : MiloTheme.accentOn)
                            .padding(.horizontal, MiloTheme.Space.three)
                            .padding(.vertical, MiloTheme.Space.two)
                            .background(empty || busy ? MiloTheme.surface : MiloTheme.accent, in: Capsule())
                    }
                    .buttonStyle(PressableStyle())
                    .disabled(busy || empty)
                }

                if let choices = model.skillChoices, !choices.isEmpty {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("This repository holds more than one skill. Pick the one to install.")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)

                        ForEach(choices, id: \.self) { choice in
                            Button {
                                Task { await install(skill: choice) }
                            } label: {
                                HStack {
                                    Text("Install \(choice)")
                                        .font(MiloTheme.Text.base.weight(.medium))
                                        .foregroundStyle(MiloTheme.foreground)
                                    Spacer(minLength: 0)
                                    Image(systemName: "plus")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(MiloTheme.accent)
                                }
                                .padding(MiloTheme.Space.three)
                                .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                            }
                            .buttonStyle(PressableStyle())
                            .disabled(busy)
                        }
                    }
                }
            }
            .padding(MiloTheme.Space.four)
            .miloGlassCard(radius: MiloTheme.Radius.lg)
        }
    }

    private var installedSection: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
            Text("Installed")
                .font(MiloTheme.Text.title)
                .foregroundStyle(MiloTheme.foreground)

            if model.installedSkills.isEmpty {
                VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                    Text("No skills installed.")
                        .font(MiloTheme.Text.body.weight(.semibold))
                        .foregroundStyle(MiloTheme.foreground)
                    Text("Add a skill by repository or install one from the popular directory below.")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(MiloTheme.Space.four)
                .miloGlassCard(radius: MiloTheme.Radius.lg)
            } else {
                VStack(spacing: MiloTheme.Space.two) {
                    ForEach(model.installedSkills) { skill in
                        HStack(alignment: .top, spacing: MiloTheme.Space.three) {
                            Button {
                                selectedSkill = SkillSheetSelection(installed: skill)
                            } label: {
                                VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                                    Text(skill.name)
                                        .font(MiloTheme.Text.body.weight(.semibold))
                                        .foregroundStyle(MiloTheme.foreground)
                                    Text(skill.origin.map { "\(skill.description) · \($0)" } ?? skill.description)
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.muted)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            MiloIconButton(systemName: "trash", size: 14, span: 36, glass: true) {
                                Task { await model.removeSkill(skill.name) }
                            }
                            .accessibilityLabel("Remove \(skill.name)")
                        }
                        .padding(MiloTheme.Space.four)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .miloGlassCard(radius: MiloTheme.Radius.lg)
                    }
                }
            }
        }
    }

    private var popularSection: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
            Text("Popular skills")
                .font(MiloTheme.Text.title)
                .foregroundStyle(MiloTheme.foreground)

            if model.popularSkillsLoading && model.popularSkills.isEmpty {
                HStack(spacing: MiloTheme.Space.two) {
                    ProgressView().controlSize(.small)
                    Text("Loading…")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }
                .padding(MiloTheme.Space.four)
                .frame(maxWidth: .infinity, alignment: .leading)
                .miloGlassCard(radius: MiloTheme.Radius.lg)
            } else if model.popularSkills.isEmpty {
                Text("Directory could not be reached.")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
                    .padding(MiloTheme.Space.four)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .miloGlassCard(radius: MiloTheme.Radius.lg)
            } else {
                VStack(spacing: MiloTheme.Space.two) {
                    ForEach(model.popularSkills) { item in
                        let installed = model.installedSkills.contains { $0.name == item.name }
                        HStack(alignment: .center, spacing: MiloTheme.Space.three) {
                            Button {
                                selectedSkill = SkillSheetSelection(popular: item, installed: installed)
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.name)
                                        .font(MiloTheme.Text.body.weight(.semibold))
                                        .foregroundStyle(MiloTheme.foreground)
                                    Text(popularSubtitle(item))
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.muted)
                                        .lineLimit(3)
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
                        .padding(MiloTheme.Space.four)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .miloGlassCard(radius: MiloTheme.Radius.lg)
                    }
                }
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

struct SkillSheetSelection: Identifiable, Equatable {
    var id: String { "\(installed ? "installed" : "popular"):\(name):\(repo ?? "")" }
    let name: String
    let description: String?
    let repo: String?
    let source: String?
    let installs: String?
    let origin: String?
    let installedAt: String?
    var installed: Bool

    init(installed skill: InstalledSkill) {
        self.name = skill.name
        self.description = skill.description
        self.repo = nil
        self.source = nil
        self.installs = nil
        self.origin = skill.origin
        self.installedAt = skill.installedAt
        self.installed = true
    }

    init(popular item: PopularSkill, installed: Bool) {
        self.name = item.name
        self.description = item.description
        self.repo = item.repo
        self.source = item.source
        self.installs = item.installs
        self.origin = nil
        self.installedAt = nil
        self.installed = installed
    }
}

struct SkillDetailSheet: View {
    let selection: SkillSheetSelection
    var onChange: (SkillSheetSelection?) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var detail: SkillDetail?
    @State private var loading = true
    @State private var error: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                    metaCard
                    instructionsCard
                }
                .padding(.horizontal, MiloTheme.margin)
                .padding(.top, MiloTheme.Space.three)
                .padding(.bottom, MiloTheme.Space.six)
            }
            .miloWallpaperBackground()
            .navigationTitle(selection.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                    }
                    .accessibilityLabel("Close")
                }
                ToolbarItem(placement: .confirmationAction) {
                    if selection.installed {
                        Button("Remove", role: .destructive) {
                            Task {
                                busy = true
                                defer { busy = false }
                                await model.removeSkill(selection.name)
                                onChange(nil)
                                dismiss()
                            }
                        }
                        .disabled(busy)
                    } else if let installSource {
                        MiloIconButton(
                            systemName: "plus",
                            size: 14,
                            span: 32,
                            primary: true,
                            disabled: busy
                        ) {
                            Task {
                                busy = true
                                defer { busy = false }
                                if await model.installSkill(source: installSource, skill: selection.name) {
                                    var next = selection
                                    next.installed = true
                                    onChange(next)
                                }
                            }
                        }
                        .accessibilityLabel("Install \(selection.name)")
                    }
                }
            }
            .task(id: selection.id) {
                await loadDetail()
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private var installSource: String? {
        selection.source ?? selection.repo
    }

    private var metaCard: some View {
        let description = detail?.description ?? selection.description
        let origin = detail?.origin ?? selection.origin ?? selection.source ?? selection.repo
        return VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            if let subtitle = metaLine, !subtitle.isEmpty {
                Text(subtitle)
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
            }
            if let description, !description.isEmpty {
                Text(description)
                    .font(MiloTheme.Text.body)
                    .foregroundStyle(MiloTheme.foreground)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let origin, !origin.isEmpty {
                if let url = URL(string: origin), origin.hasPrefix("http://") || origin.hasPrefix("https://") {
                    Link(origin, destination: url)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.accent)
                } else {
                    Text(origin)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(MiloTheme.Space.four)
        .miloGlassCard(radius: MiloTheme.Radius.lg)
    }

    private var instructionsCard: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            Text("INSTRUCTIONS")
                .font(MiloTheme.Text.meta.weight(.semibold))
                .tracking(1.0)
                .foregroundStyle(MiloTheme.muted)

            if loading {
                HStack(spacing: MiloTheme.Space.two) {
                    ProgressView().controlSize(.small)
                    Text("Loading instructions…")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }
            } else if let error {
                Text(error)
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.danger)
            } else if let body = detail?.body, !body.isEmpty {
                Prose(text: body, color: MiloTheme.foreground)
            } else {
                Text("No instructions found.")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(MiloTheme.Space.four)
        .miloGlassCard(radius: MiloTheme.Radius.lg)
    }

    private var metaLine: String? {
        var parts: [String] = []
        if let repo = selection.repo, !repo.isEmpty { parts.append(repo) }
        if let installs = selection.installs, !installs.isEmpty { parts.append("\(installs) installs") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func loadDetail() async {
        loading = true
        error = nil
        do {
            detail = try await model.skillDetail(
                name: selection.name,
                source: selection.installed ? nil : installSource
            )
        } catch {
            self.error = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
        loading = false
    }
}
