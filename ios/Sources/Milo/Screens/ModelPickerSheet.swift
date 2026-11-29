import SwiftUI

/// Choosing the model: the providers this install can reach, then what each one
/// serves. The row leads with the size, because that is what tells two models of
/// the same family apart, and the slug is what is scanned.
///
/// A provider's catalog runs to hundreds of models, so the list is searched rather
/// than scrolled — the browser's own filter, reading the slug, the display name and
/// the daemon's shortened label the row is drawn with.
struct ModelPickerSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.sizeCategory) private var sizeCategory
    @State private var provider = ""
    @State private var query = ""

    var body: some View {
        NavigationStack {
            List {
                Section("Provider") {
                    ForEach(model.providers) { entry in
                        Button {
                            provider = entry.id
                            Task { await model.loadModels(from: entry.id) }
                        } label: {
                            HStack(spacing: MiloTheme.Space.two) {
                                ProviderMark(id: entry.id, size: 20)
                                Text(entry.name).foregroundStyle(MiloTheme.foreground)
                                Spacer()
                                if entry.id == provider {
                                    Image(systemName: "checkmark").foregroundStyle(MiloTheme.accent)
                                }
                            }
                        }
                    }
                }

                Section("Model") {
                    if let error = model.modelApplyError {
                        Text(error).foregroundStyle(MiloTheme.danger)
                    }
                    if model.modelsLoading {
                        HStack(spacing: MiloTheme.Space.two) {
                            ProgressView().controlSize(.small)
                            Text("Reading the catalog…").foregroundStyle(MiloTheme.muted)
                        }
                    }
                    if let manual = manualModelId {
                        Button {
                            Task {
                                if await model.choose(manual, from: provider) { dismiss() }
                            }
                        } label: {
                            HStack(spacing: MiloTheme.Space.two) {
                                Image(systemName: "plus.circle")
                                    .foregroundStyle(MiloTheme.accent)
                                Text("Use “\(manual)”")
                                    .foregroundStyle(MiloTheme.foreground)
                                Spacer()
                            }
                        }
                    }
                    ForEach(matches) { entry in
                        Button {
                            Task {
                                if await model.choose(entry.id, from: provider) { dismiss() }
                            }
                        } label: {
                            HStack(spacing: MiloTheme.Space.two) {
                                VStack(alignment: .leading, spacing: 2) {
                                    // Both lines come from the daemon, projected
                                    // from the one shortening every surface shares.
                                    Text(entry.title)
                                        .foregroundStyle(MiloTheme.foreground)
                                        .lineLimit(sizeCategory.isAccessibilityCategory ? 3 : 1)
                                    if let note = entry.note {
                                        Text(note)
                                            .font(MiloTheme.Text.meta)
                                            .foregroundStyle(MiloTheme.muted)
                                            .lineLimit(sizeCategory.isAccessibilityCategory ? 3 : 1)
                                    }
                                }
                                Spacer(minLength: MiloTheme.Space.two)
                                if entry.id == model.modelName && provider == model.providerId {
                                    Image(systemName: "checkmark").foregroundStyle(MiloTheme.accent)
                                }
                            }
                        }
                    }
                    // A list that came back with nothing says which nothing it is, rather
                    // than leaving the section blank under the field — and a refusal wears
                    // the tone a failure wears.
                    if matches.isEmpty && !model.modelsLoading && manualModelId == nil {
                        Text(emptyLine)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(model.modelsError == nil ? MiloTheme.muted : MiloTheme.danger)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .miloWallpaperBackground()
            // The platform's own search, over the list rather than in it: it filters the
            // catalog below and nothing else, and it is the field this surface already has —
            // in the material the platform draws it in.
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Filter models")
            // How hard the model thinks, pinned under the catalog: the model and the effort
            // it runs at are one choice, so the slider stays in reach while the list scrolls
            // — the browser's own foot on its model panel.
            .safeAreaInset(edge: .bottom) {
                if !model.efforts.isEmpty {
                    ReasoningSlider(efforts: model.efforts, value: model.effort) { level in
                        Task { await model.setEffort(level) }
                    }
                    .padding(.horizontal, MiloTheme.margin)
                    .padding(.vertical, MiloTheme.Space.four)
                    .background(.bar)
                }
            }
            .disabled(model.modelApplying)
            .interactiveDismissDisabled(model.modelApplying)
            .navigationTitle("Model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }.disabled(model.modelApplying)
                }
            }
        }
        .presentationBackground(MiloTheme.background)
        .task {
            await model.openPicker()
            provider = model.catalogProvider
            // The slider's stops are the settings read's own list, so the picker asks for
            // them here when the sheet is the first thing opened.
            if model.efforts.isEmpty { await model.loadSettings() }
        }
    }

    /// What the Model section draws: the whole catalog, or the part of it the field is
    /// asking for — the same three words the browser filters on.
    private var matches: [ModelInfo] {
        guard !model.modelsLoading, provider == model.catalogProvider else { return [] }
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !needle.isEmpty else { return model.models }
        return model.models.filter {
            "\($0.id) \($0.name ?? "") \($0.label ?? "")".lowercased().contains(needle)
        }
    }

    private var manualModelId: String? {
        guard !model.modelsLoading, provider == model.catalogProvider else { return nil }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !model.models.contains(where: { $0.id == trimmed }) else { return nil }
        return trimmed
    }

    /// Why the section is empty: the reason the catalog never came, the field matching
    /// nothing in one that did, or a catalog that holds nothing at all — the browser's own
    /// words for the last.
    private var emptyLine: String {
        if let reason = model.modelsError { return reason }
        return model.models.isEmpty ? "This provider reports no models. Type a model ID above to use it." : "No models match."
    }
}
