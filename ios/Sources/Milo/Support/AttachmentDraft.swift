import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// A file the person picked and the daemon has not been given yet: the bytes are held here
/// until they are posted, which is what lets the message draw the picture before the upload
/// has landed. What comes back is a `FrameAttachment`, named by the id the daemon registered
/// it under — the received file on the wire, this one in hand.
struct AttachmentDraft: Identifiable, Hashable {
    let id = UUID()
    let name: String
    let mimeType: String
    let data: Data
    /// The photo-library identifier when picked from the recent photos strip, so the strip
    /// reflects which thumbnails are already attached and can toggle them on and off.
    var assetId: String? = nil

    var image: Bool { mimeType.hasPrefix("image/") }
    var size: Int { data.count }

    /// The daemon's own ceiling — `MAX_UPLOAD` in `src/gateways/web/http.ts`. Refusing here
    /// says the reason where the file was chosen, instead of leaving a large POST to fail
    /// afterwards with nothing on screen to explain it.
    static let maxBytes = 50 * 1024 * 1024
}

/// Reads images and files from `UIPasteboard.general` into `AttachmentDraft` items.
@MainActor
enum ClipboardAttachmentReader {
    private static let attachableTypes: [UTType] = [.image, .fileURL, .pdf, .audio]

    /// True when the clipboard holds an image or file that can be attached without
    /// triggering a paste-permission prompt just to check.
    static var hasAttachableContent: Bool {
        let pb = UIPasteboard.general
        if pb.hasImages { return true }
        return pb.itemProviders.contains { provider in
            provider.registeredTypeIdentifiers.contains { id in
                guard let type = UTType(id) else { return false }
                return attachableTypes.contains { type.conforms(to: $0) }
            }
        }
    }

    static func read() async -> (drafts: [AttachmentDraft], problems: [String]) {
        let pb = UIPasteboard.general
        var drafts: [AttachmentDraft] = []
        var problems: [String] = []

        let providers = pb.itemProviders
        for (index, provider) in providers.enumerated() {
            if let imageTypeId = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true }),
               let type = UTType(imageTypeId) {
                let data = await loadData(provider: provider, typeIdentifier: imageTypeId)
                if let data, !data.isEmpty {
                    let ext = type.preferredFilenameExtension ?? "png"
                    let name = (provider.suggestedName ?? "pasted-image-\(index + 1)") + ".\(ext)"
                    let mime = type.preferredMIMEType ?? "image/png"
                    appendChecked(AttachmentDraft(name: name, mimeType: mime, data: data), to: &drafts, problems: &problems)
                    continue
                }
            }

            if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                if let url = await loadFileURL(provider: provider), url.isFileURL {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    if let data = try? Data(contentsOf: url), !data.isEmpty {
                        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                        appendChecked(AttachmentDraft(name: url.lastPathComponent, mimeType: mime, data: data), to: &drafts, problems: &problems)
                        continue
                    }
                }
            }

            if let fileTypeId = provider.registeredTypeIdentifiers.first(where: { id in
                guard let type = UTType(id) else { return false }
                return type.conforms(to: .pdf) || type.conforms(to: .audio)
            }), let type = UTType(fileTypeId) {
                if let data = await loadData(provider: provider, typeIdentifier: fileTypeId), !data.isEmpty {
                    let ext = type.preferredFilenameExtension.map { ".\($0)" } ?? ""
                    let name = provider.suggestedName ?? "pasted-file-\(index + 1)\(ext)"
                    let mime = type.preferredMIMEType ?? "application/octet-stream"
                    appendChecked(AttachmentDraft(name: name, mimeType: mime, data: data), to: &drafts, problems: &problems)
                }
            }
        }

        if drafts.isEmpty, let images = pb.images, !images.isEmpty {
            for (index, image) in images.enumerated() {
                guard let data = image.pngData() ?? image.jpegData(compressionQuality: 0.9) else { continue }
                let mime = image.pngData() != nil ? "image/png" : "image/jpeg"
                let ext = mime == "image/png" ? "png" : "jpg"
                appendChecked(AttachmentDraft(name: "pasted-image-\(index + 1).\(ext)", mimeType: mime, data: data), to: &drafts, problems: &problems)
            }
        }

        return (drafts, problems)
    }

    private static func appendChecked(_ draft: AttachmentDraft, to drafts: inout [AttachmentDraft], problems: inout [String]) {
        guard draft.size <= AttachmentDraft.maxBytes else {
            problems.append("\(draft.name) is larger than 50 MB.")
            return
        }
        drafts.append(draft)
    }

    private static func loadData(provider: NSItemProvider, typeIdentifier: String) async -> Data? {
        await withCheckedContinuation { continuation in
            provider.loadDataRepresentation(forTypeIdentifier: typeIdentifier) { data, _ in
                continuation.resume(returning: data)
            }
        }
    }

    private static func loadFileURL(provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier) { item, _ in
                continuation.resume(returning: item as? URL)
            }
        }
    }
}

/// The files picked and not yet sent, above the field: a thumbnail with its remove button for
/// a picture, and a glass chip for any other document.
struct DraftStrip: View {
    let drafts: [AttachmentDraft]
    let onRemove: (AttachmentDraft) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let thumbSpan: CGFloat = 68

    private var itemTransition: AnyTransition {
        reduceMotion
            ? .opacity
            : .asymmetric(
                insertion: .scale(scale: 0.76, anchor: .bottom).combined(with: .opacity),
                removal: .scale(scale: 0.72, anchor: .center).combined(with: .opacity)
            )
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .bottom, spacing: MiloTheme.Space.two) {
                ForEach(drafts) { draft in
                    item(draft)
                        .transition(itemTransition)
                }
            }
            .padding(.horizontal, MiloTheme.Space.three)
            .padding(.top, MiloTheme.Space.two)
            .padding(.bottom, MiloTheme.Space.one)
            .animation(reduceMotion ? nil : .spring(duration: 0.3, bounce: 0.18), value: drafts)
        }
        .clipShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
        .sensoryFeedback(.impact(flexibility: .soft, intensity: 0.45), trigger: drafts.count)
    }

    @ViewBuilder
    private func item(_ draft: AttachmentDraft) -> some View {
        if draft.image, let picture = UIImage(data: draft.data) {
            DraftThumbnail(picture: picture, name: draft.name, span: Self.thumbSpan) {
                onRemove(draft)
            }
        } else {
            fileChip(draft)
        }
    }

    private func fileChip(_ draft: AttachmentDraft) -> some View {
        HStack(spacing: MiloTheme.Space.two) {
            Image(systemName: "doc")
                .font(.system(size: 14))
                .foregroundStyle(MiloTheme.accent)
            Text(draft.name)
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.foreground2)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: 180, alignment: .leading)
            Button {
                onRemove(draft)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(MiloTheme.muted)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Remove \(draft.name)")
        }
        .padding(.leading, MiloTheme.Space.three)
        .padding(.trailing, MiloTheme.Space.one)
        .padding(.vertical, MiloTheme.Space.one)
        .background(Capsule().fill(MiloTheme.surface))
    }
}

/// The files on the person's own message, drawn from the bytes still in hand. A file the
/// daemon delivered comes by its id through `Attachments`; this is the other half — the
/// picture shown from what was picked, before the daemon has been given it, so a message
/// never appears to have sent a file it did not.
struct DraftAttachments: View {
    let items: [AttachmentDraft]
    var alignment: HorizontalAlignment = .leading
    var sending = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var zoom
    @State private var presentation: DraftPresentation?

    private struct DraftPresentation: Identifiable {
        let id = UUID()
        let items: [PictureItem]
        let initialIndex: Int
        var sourceId: String
    }

    private var images: [AttachmentDraft] { items.filter(\.image) }
    private var others: [AttachmentDraft] { items.filter { !$0.image } }
    private static let gridColumns = [
        GridItem(.flexible(), spacing: MiloTheme.Space.two, alignment: .top),
        GridItem(.flexible(), spacing: MiloTheme.Space.two, alignment: .top),
    ]

    private func openGallery(at tapped: AttachmentDraft) {
        let gallery = images.compactMap { entry -> PictureItem? in
            guard let picture = UIImage(data: entry.data) else { return nil }
            return PictureItem(id: entry.id.uuidString, image: picture, alt: entry.name)
        }
        guard let idx = gallery.firstIndex(where: { $0.id == tapped.id.uuidString }) else { return }
        presentation = DraftPresentation(items: gallery, initialIndex: idx, sourceId: tapped.id.uuidString)
    }

    var body: some View {
        VStack(alignment: alignment, spacing: MiloTheme.Space.two) {
            if images.count == 1, let item = images.first, let picture = UIImage(data: item.data) {
                DraftPicture(
                    picture: picture,
                    alt: item.name,
                    alignment: alignment == .trailing ? .trailing : .leading,
                    sending: sending
                )
            } else if images.count == 2 {
                HStack(alignment: .top, spacing: MiloTheme.Space.two) {
                    ForEach(images) { item in
                        if let picture = UIImage(data: item.data) {
                            thumbnail(item: item, picture: picture, maxWidth: nil)
                        }
                    }
                }
            } else if images.count > 2 {
                LazyVGrid(columns: Self.gridColumns, alignment: alignment, spacing: MiloTheme.Space.two) {
                    ForEach(images) { item in
                        if let picture = UIImage(data: item.data) {
                            thumbnail(item: item, picture: picture, maxWidth: .infinity)
                        }
                    }
                }
            }

            ForEach(others) { item in
                HStack(spacing: MiloTheme.Space.two) {
                    Image(systemName: "doc")
                    Text(item.name).lineLimit(1)
                    Spacer(minLength: MiloTheme.Space.two)
                    Text(Attachments.bytes(item.size))
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }
                .font(MiloTheme.Text.base)
                .foregroundStyle(MiloTheme.foreground)
                .padding(MiloTheme.Space.three)
                .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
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

    private func thumbnail(item: AttachmentDraft, picture: UIImage, maxWidth: CGFloat?) -> some View {
        Button { openGallery(at: item) } label: {
            Image(uiImage: picture)
                .resizable()
                .scaledToFit()
                .opacity(sending ? 0.78 : 1)
                .overlay(alignment: .bottomTrailing) {
                    if sending {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(.white)
                            .padding(6)
                            .background(.black.opacity(0.45), in: Circle())
                            .padding(MiloTheme.Space.two)
                            .transition(.opacity.combined(with: .scale(scale: 0.75)))
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: sending)
        }
        .buttonStyle(PressableStyle())
        .matchedTransitionSource(id: item.id.uuidString, in: zoom)
        .frame(maxWidth: maxWidth, maxHeight: Picture.chatMaxHeight, alignment: alignment == .trailing ? .trailing : .leading)
        .accessibilityLabel(item.name.isEmpty ? "Picture" : item.name)
        .accessibilityHint("Opens the picture to zoom")
    }
}

private struct DraftThumbnail: View {
    let picture: UIImage
    let name: String
    let span: CGFloat
    let onRemove: () -> Void
    @Namespace private var zoom
    @State private var open = false

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Button { open = true } label: {
                Image(uiImage: picture)
                    .resizable()
                    .scaledToFill()
                    .frame(width: span, height: span)
                    .clipShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
            }
            .buttonStyle(PressableStyle())
            .matchedTransitionSource(id: "picture", in: zoom)
            .accessibilityLabel(name.isEmpty ? "Picture" : name)
            .accessibilityHint("Opens the picture to zoom")

            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 22, height: 22)
                    .background(.black.opacity(0.6), in: Circle())
                    .padding(MiloTheme.Space.one)
                    .frame(width: 44, height: 44, alignment: .topTrailing)
                    .contentShape(Rectangle())
            }
            .buttonStyle(PressableStyle())
            .accessibilityLabel("Remove \(name)")
        }
        .fullScreenCover(isPresented: $open) {
            PictureViewer(image: picture, alt: name)
                .navigationTransition(.zoom(sourceID: "picture", in: zoom))
                .presentationBackground(.clear)
        }
    }
}

private struct DraftPicture: View {
    let picture: UIImage
    let alt: String
    var maxWidth: CGFloat? = Picture.chatMaxWidth
    var alignment: Alignment = .leading
    var sending = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var zoom
    @State private var open = false

    var body: some View {
        Button { open = true } label: {
            Image(uiImage: picture)
                .resizable()
                .scaledToFit()
                .opacity(sending ? 0.78 : 1)
                .overlay(alignment: .bottomTrailing) {
                    if sending {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(.white)
                            .padding(6)
                            .background(.black.opacity(0.45), in: Circle())
                            .padding(MiloTheme.Space.two)
                            .transition(.opacity.combined(with: .scale(scale: 0.75)))
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: sending)
        }
        .buttonStyle(PressableStyle())
        .matchedTransitionSource(id: "picture", in: zoom)
        .frame(maxWidth: maxWidth, maxHeight: Picture.chatMaxHeight, alignment: alignment)
        .accessibilityLabel(alt.isEmpty ? "Picture" : alt)
        .accessibilityHint("Opens the picture to zoom")
        .fullScreenCover(isPresented: $open) {
            PictureViewer(image: picture, alt: alt)
                .navigationTransition(.zoom(sourceID: "picture", in: zoom))
                .presentationBackground(.clear)
        }
    }
}
