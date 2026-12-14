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
        VStack(spacing: MiloTheme.Space.three) {
            header
            providerStrip
            filterField
                .padding(.horizontal, MiloTheme.margin)

            List {
                if let error = model.modelApplyError {
                    Text(error)
                        .foregroundStyle(MiloTheme.danger)
                        .listRowBackground(Color.clear)
                }
                if model.modelsLoading {
                    HStack(spacing: MiloTheme.Space.two) {
                        ProgressView().controlSize(.small)
                        Text("Reading the catalog…").foregroundStyle(MiloTheme.muted)
                    }
                    .listRowBackground(Color.clear)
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
                    .listRowBackground(Color.clear)
                }
                ForEach(matches) { entry in
                    Button {
                        Task {
                            if await model.choose(entry.id, from: provider) { dismiss() }
                        }
                    } label: {
                        HStack(spacing: MiloTheme.Space.two) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(displayTitle(for: entry))
                                    .foregroundStyle(MiloTheme.foreground)
                                    .lineLimit(sizeCategory.isAccessibilityCategory ? 3 : 1)
                                if let note = displayNote(for: entry) {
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
                    .listRowBackground(Color.clear)
                }
                // A list that came back with nothing says which nothing it is, rather
                // than leaving the section blank under the field — and a refusal wears
                // the tone a failure wears.
                if matches.isEmpty && !model.modelsLoading && manualModelId == nil {
                    Text(emptyLine)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(model.modelsError == nil ? MiloTheme.muted : MiloTheme.danger)
                        .listRowBackground(Color.clear)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)

            if !model.efforts.isEmpty {
                ReasoningSlider(efforts: model.efforts, value: model.effort) { level in
                    Task { await model.setEffort(level) }
                }
                .padding(.horizontal, MiloTheme.margin)
                .padding(.bottom, MiloTheme.Space.three)
            }
        }
        .padding(.top, MiloTheme.Space.five)
        .disabled(model.modelApplying)
        .interactiveDismissDisabled(model.modelApplying)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task {
            await model.openPicker()
            provider = model.catalogProvider
            // The slider's stops are the settings read's own list, so the picker asks for
            // them here when the sheet is the first thing opened.
            if model.efforts.isEmpty { await model.loadSettings() }
        }
    }

    private var header: some View {
        HStack {
            Text("Model")
                .font(MiloTheme.Text.body.weight(.semibold))
                .foregroundStyle(MiloTheme.foreground)

            Spacer(minLength: MiloTheme.Space.two)

            MiloIconButton(
                systemName: "xmark",
                size: 14,
                span: 34,
                glass: true,
                disabled: model.modelApplying,
                action: { dismiss() }
            )
            .accessibilityLabel("Close")
        }
        .padding(.horizontal, MiloTheme.margin)
    }

    private var providerStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: MiloTheme.Space.two) {
                ForEach(orderedProviders) { entry in
                    let selected = entry.id == provider
                    Button {
                        provider = entry.id
                        Task { await model.loadModels(from: entry.id) }
                    } label: {
                        HStack(spacing: MiloTheme.Space.two) {
                            ProviderMark(id: entry.id, size: 16, tint: selected ? MiloTheme.accentOn : MiloTheme.foreground)
                            Text(entry.name)
                                .font(MiloTheme.Text.base.weight(.medium))
                                .lineLimit(1)
                        }
                        .foregroundStyle(selected ? MiloTheme.accentOn : MiloTheme.foreground)
                        .padding(.horizontal, MiloTheme.Space.three)
                        .padding(.vertical, MiloTheme.Space.two)
                        .background(
                            selected ? MiloTheme.accent : Color(.secondarySystemFill),
                            in: Capsule()
                        )
                        .contentShape(Capsule())
                    }
                    .buttonStyle(PressableStyle())
                }
            }
            .padding(.horizontal, MiloTheme.margin)
        }
    }

    private var filterField: some View {
        HStack(spacing: MiloTheme.Space.two) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(MiloTheme.muted)
            TextField("Filter models", text: $query)
                .font(MiloTheme.Text.base)
                .foregroundStyle(MiloTheme.foreground)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 15))
                        .foregroundStyle(MiloTheme.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear filter")
            }
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .frame(height: 38)
        .background(Color(.secondarySystemFill), in: Capsule())
    }

    /// What the Model section draws: the whole catalog, or the part of it the field is
    /// asking for — the same three words the browser filters on.
    private var orderedProviders: [ProviderInfo] {
        guard let activeIndex = model.providers.firstIndex(where: { $0.id == model.providerId }) else {
            return model.providers
        }
        var list = model.providers
        let active = list.remove(at: activeIndex)
        list.insert(active, at: 0)
        return list
    }

    private var matches: [ModelInfo] {
        guard !model.modelsLoading, provider == model.catalogProvider else { return [] }
        let needle = query.trimmingCharacters(in: .whitespaces).lowercased()
        var list = needle.isEmpty
            ? model.models
            : model.models.filter {
                "\($0.id) \($0.name ?? "") \($0.label ?? "")".lowercased().contains(needle)
            }
        if provider == model.providerId,
           let selectedIndex = list.firstIndex(where: { $0.id == model.modelName }) {
            let selected = list.remove(at: selectedIndex)
            list.insert(selected, at: 0)
        }
        return list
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
    private func displayTitle(for entry: ModelInfo) -> String {
        guard let name = entry.name?.trimmingCharacters(in: .whitespacesAndNewlines),
              !name.isEmpty else {
            return entry.title
        }
        return name.replacingOccurrences(of: "-", with: " ")
    }

    private func displayNote(for entry: ModelInfo) -> String? {
        guard let name = entry.name?.trimmingCharacters(in: .whitespacesAndNewlines),
              !name.isEmpty else {
            return entry.note
        }
        let slug = entry.title
        guard let note = entry.note, !note.isEmpty else {
            return slug == displayTitle(for: entry) ? nil : slug
        }
        if note == name {
            return slug
        }
        let suffix = " · \(name)"
        if note.hasSuffix(suffix) {
            return String(note.dropLast(suffix.count)) + " · \(slug)"
        }
        return note
    }

    private var emptyLine: String {
        if let reason = model.modelsError { return reason }
        return model.models.isEmpty ? "This provider reports no models. Type a model ID above to use it." : "No models match."
    }
}
