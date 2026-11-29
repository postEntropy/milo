import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Share Extension entry point: collects shared URLs, text, images, or files and hands
/// them off to the main Milo app via `milo://share`.
@objc(ShareViewController)
final class ShareViewController: UIViewController {
    private var model = ShareModel()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear

        let root = ShareSheetView(
            model: model,
            onCancel: { [weak self] in
                let error = NSError(domain: "dev.milo.app.share", code: NSUserCancelledError)
                self?.extensionContext?.cancelRequest(withError: error)
            },
            onSend: { [weak self] in
                self?.handoffToApp()
            }
        )

        let host = UIHostingController(rootView: root)
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        host.view.backgroundColor = .clear
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)

        Task { await model.load(from: extensionContext?.inputItems ?? []) }
    }

    private func handoffToApp() {
        var components = URLComponents()
        components.scheme = "milo"
        components.host = "share"

        var items: [URLQueryItem] = []
        let combinedText = model.composedText
        if !combinedText.isEmpty {
            items.append(URLQueryItem(name: "text", value: combinedText))
        }

        if !model.attachments.isEmpty {
            var pbItems: [[String: Any]] = []
            for attachment in model.attachments.prefix(4) {
                var dict: [String: Any] = [
                    "dev.milo.attachment.name": Data(attachment.name.utf8),
                    "dev.milo.attachment.mime": Data(attachment.mimeType.utf8),
                ]
                if attachment.mimeType.hasPrefix("image/") {
                    dict[UTType.png.identifier] = attachment.data
                } else {
                    dict[UTType.data.identifier] = attachment.data
                }
                pbItems.append(dict)
            }
            UIPasteboard.general.items = pbItems
            items.append(URLQueryItem(name: "pasteboard", value: "1"))
        }

        components.queryItems = items.isEmpty ? nil : items
        guard let url = components.url else {
            extensionContext?.completeRequest(returningItems: nil)
            return
        }

        openURL(url)
        extensionContext?.completeRequest(returningItems: nil)
    }

    private func openURL(_ url: URL) {
        if let context = extensionContext {
            context.open(url) { [weak self] opened in
                if !opened {
                    Task { @MainActor in
                        self?.openViaResponderChain(url)
                    }
                }
            }
        } else {
            openViaResponderChain(url)
        }
    }

    private func openViaResponderChain(_ url: URL) {
        let selector = NSSelectorFromString("openURL:")
        var responder: UIResponder? = self
        while let current = responder {
            if current.responds(to: selector) {
                _ = current.perform(selector, with: url)
                return
            }
            responder = current.next
        }
    }
}

struct SharedAttachment: Identifiable {
    let id = UUID()
    let name: String
    let mimeType: String
    let data: Data
    var previewImage: UIImage? {
        mimeType.hasPrefix("image/") ? UIImage(data: data) : nil
    }
}

@MainActor
@Observable
final class ShareModel {
    var loading = true
    var sharedURL: String?
    var sharedText: String = ""
    var note: String = ""
    var attachments: [SharedAttachment] = []

    var composedText: String {
        var parts: [String] = []
        let trimmedNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedNote.isEmpty { parts.append(trimmedNote) }
        let trimmedText = sharedText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedText.isEmpty, trimmedText != sharedURL {
            parts.append(trimmedText)
        }
        if let sharedURL, !sharedURL.isEmpty {
            parts.append(sharedURL)
        }
        return parts.joined(separator: "\n\n")
    }

    var canSend: Bool {
        !loading && (!composedText.isEmpty || !attachments.isEmpty)
    }

    func load(from inputItems: [Any]) async {
        defer { loading = false }
        let extensions = inputItems.compactMap { $0 as? NSExtensionItem }
        for item in extensions {
            for provider in item.attachments ?? [] {
                if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let loaded = try? await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL {
                    if loaded.isFileURL {
                        await appendFile(at: loaded)
                    } else if sharedURL == nil {
                        sharedURL = loaded.absoluteString
                    }
                    continue
                }

                if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    if let image = try? await provider.loadItem(forTypeIdentifier: UTType.image.identifier) as? UIImage,
                       let data = image.jpegData(compressionQuality: 0.88) {
                        attachments.append(SharedAttachment(name: "image-\(attachments.count + 1).jpg", mimeType: "image/jpeg", data: data))
                        continue
                    }
                    if let url = try? await provider.loadItem(forTypeIdentifier: UTType.image.identifier) as? URL {
                        await appendFile(at: url, fallbackMime: "image/jpeg")
                        continue
                    }
                    if let data = try? await provider.loadItem(forTypeIdentifier: UTType.image.identifier) as? Data {
                        attachments.append(SharedAttachment(name: "image-\(attachments.count + 1).jpg", mimeType: "image/jpeg", data: data))
                        continue
                    }
                }

                if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                   let text = try? await provider.loadItem(forTypeIdentifier: UTType.plainText.identifier) as? String {
                    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        if sharedText.isEmpty {
                            sharedText = trimmed
                        } else {
                            sharedText += "\n" + trimmed
                        }
                    }
                    continue
                }

                if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
                   let fileURL = try? await provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier) as? URL {
                    await appendFile(at: fileURL)
                    continue
                }

                if provider.hasItemConformingToTypeIdentifier(UTType.data.identifier),
                   let data = try? await provider.loadItem(forTypeIdentifier: UTType.data.identifier) as? Data {
                    let name = provider.suggestedName ?? "file-\(attachments.count + 1)"
                    attachments.append(SharedAttachment(name: name, mimeType: "application/octet-stream", data: data))
                }
            }
        }
    }

    private func appendFile(at url: URL, fallbackMime: String = "application/octet-stream") async {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return }
        let ext = url.pathExtension
        let mime = UTType(filenameExtension: ext)?.preferredMIMEType ?? fallbackMime
        attachments.append(SharedAttachment(name: url.lastPathComponent, mimeType: mime, data: data))
    }
}

private struct ShareSheetView: View {
    @Bindable var model: ShareModel
    let onCancel: () -> Void
    let onSend: () -> Void

    var body: some View {
        NavigationStack {
            Form {
                if model.loading {
                    HStack(spacing: 12) {
                        ProgressView()
                        Text("Preparing shared content…")
                            .foregroundStyle(.secondary)
                    }
                } else {
                    if let url = model.sharedURL {
                        Section("Link") {
                            Text(url)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .lineLimit(3)
                        }
                    }

                    if !model.sharedText.isEmpty, model.sharedText != model.sharedURL {
                        Section("Text") {
                            Text(model.sharedText)
                                .font(.body)
                                .lineLimit(6)
                        }
                    }

                    if !model.attachments.isEmpty {
                        Section("Attachments") {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 10) {
                                    ForEach(model.attachments) { item in
                                        if let img = item.previewImage {
                                            Image(uiImage: img)
                                                .resizable()
                                                .scaledToFill()
                                                .frame(width: 68, height: 68)
                                                .clipShape(RoundedRectangle(cornerRadius: 10))
                                        } else {
                                            Label(item.name, systemImage: "doc")
                                                .font(.footnote)
                                                .padding(.horizontal, 10)
                                                .padding(.vertical, 8)
                                                .background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
                                        }
                                    }
                                }
                                .padding(.vertical, 4)
                            }
                        }
                    }

                    Section("Note") {
                        TextField("Add a note for Milo…", text: $model.note, axis: .vertical)
                            .lineLimit(2...6)
                    }
                }
            }
            .navigationTitle("Share to Milo")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Open in Milo", action: onSend)
                        .fontWeight(.semibold)
                        .disabled(!model.canSend)
                }
            }
        }
    }
}
