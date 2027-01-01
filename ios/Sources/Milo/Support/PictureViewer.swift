import SwiftUI
import UIKit

/**
 A picture drawn in place, and the whole of it when pressed: full screen, pinch and double
 tap to zoom, drag around it once it is zoomed, and a drag down to give it back.

 One view for every picture the app draws — the files delivered into a conversation, one in
 a reply, one in the panel — so a picture behaves the same wherever it stands rather than
 the chat having a viewer and the panel not. The bytes arrive through the same URL the
 image loader already holds, so the platform's cache answers the full screen instead of the
 daemon being asked for the same file twice.
 */
struct Picture: View {
    /// Default inline size cap in chat threads so tall screenshots stay compact
    /// until tapped open in `PictureViewer`.
    static let chatMaxWidth: CGFloat = 240
    static let chatMaxHeight: CGFloat = 220

    let url: URL
    /// The words that stand for the picture where it cannot be drawn, and what the
    /// accessible reading of it says.
    var alt: String = ""
    /// The widest it draws in place. The thread leaves it at the width of a message; the
    /// panel hands it the column.
    var maxWidth: CGFloat? = Picture.chatMaxWidth
    /// The tallest it draws in place. The thread caps tall images so a screenshot does not
    /// fill the screen; the panel leaves it uncapped.
    var maxHeight: CGFloat? = Picture.chatMaxHeight
    var alignment: Alignment = .leading
    /// The picture's own travel into the full screen: it grows out of where it stands
    /// rather than another screen sliding over it.
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var zoom
    @State private var open = false
    @State private var revealed = false

    var body: some View {
        AsyncImage(url: url) { phase in
            switch phase {
            case .success(let image):
                Button { open = true } label: {
                    image
                        .resizable()
                        .scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                        .opacity(revealed || reduceMotion ? 1 : 0)
                        .scaleEffect(revealed || reduceMotion ? 1 : 0.96)
                        .onAppear {
                            guard !revealed else { return }
                            if reduceMotion {
                                revealed = true
                            } else {
                                withAnimation(.smooth(duration: 0.28)) {
                                    revealed = true
                                }
                            }
                        }
                }
                .buttonStyle(PressableStyle())
                .matchedTransitionSource(id: "picture", in: zoom)
                .accessibilityLabel(alt.isEmpty ? "Picture" : alt)
                .accessibilityHint("Opens the picture to zoom")
            case .empty:
                RoundedRectangle(cornerRadius: MiloTheme.Radius.md)
                    .fill(MiloTheme.surface)
                    .frame(height: min(160, maxHeight ?? 160))
                    .overlay { ProgressView().controlSize(.small) }
                    .transition(.opacity)
            case .failure:
                // A picture that will not load says so, rather than leaving an empty box
                // standing in its place.
                Text("That picture could not be shown.")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
                    .transition(.opacity)
            @unknown default:
                EmptyView()
            }
        }
        .frame(maxWidth: maxWidth, maxHeight: maxHeight, alignment: alignment)
        .fullScreenCover(isPresented: $open) {
            PictureViewer(url: url, alt: alt)
                .navigationTransition(.zoom(sourceID: "picture", in: zoom))
                .presentationBackground(.clear)
        }
    }
}

struct PictureItem: Identifiable, Hashable {
    let id: String
    let url: URL?
    let image: UIImage?
    let alt: String

    init(id: String? = nil, url: URL, alt: String = "") {
        self.id = id ?? url.absoluteString
        self.url = url
        self.image = nil
        self.alt = alt
    }

    init(id: String = UUID().uuidString, image: UIImage, alt: String = "") {
        self.id = id
        self.url = nil
        self.image = image
        self.alt = alt
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(id)
    }

    static func == (lhs: PictureItem, rhs: PictureItem) -> Bool {
        lhs.id == rhs.id
    }
}

/**
 A picture on its own, over everything: the conversation stays behind it, dimmed, rather
 than being replaced by another page. When multiple items are passed, horizontal paging
 steps between them while keeping pinch/double-tap zoom per page.
 */
struct PictureViewer: View {
    let items: [PictureItem]
    let onIndexChange: ((Int) -> Void)?
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    @State private var index: Int
    @State private var loaded: [String: LoadedPicture] = [:]
    @State private var failedIds: Set<String> = []
    @State private var chromeVisible = true
    @State private var zoomScale: CGFloat = 1
    @State private var resetToken = 0
    @State private var sharing = false
    @State private var copied = false
    @State private var copyResetTask: Task<Void, Never>?

    init(url: URL, alt: String = "") {
        self.items = [PictureItem(url: url, alt: alt)]
        self._index = State(initialValue: 0)
        self.onIndexChange = nil
    }

    init(image: UIImage, alt: String = "") {
        self.items = [PictureItem(image: image, alt: alt)]
        self._index = State(initialValue: 0)
        self.onIndexChange = nil
    }

    init(items: [PictureItem], initialIndex: Int = 0, onIndexChange: ((Int) -> Void)? = nil) {
        self.items = items
        let clamped = min(max(0, initialIndex), max(0, items.count - 1))
        self._index = State(initialValue: clamped)
        self.onIndexChange = onIndexChange
    }

    private struct LoadedPicture {
        let image: UIImage
        let data: Data?
        let mimeType: String?
    }

    private var currentItem: PictureItem? {
        guard !items.isEmpty else { return nil }
        return items[min(max(0, index), items.count - 1)]
    }

    private var activeAlt: String {
        currentItem?.alt ?? ""
    }

    private var activeLoaded: LoadedPicture? {
        guard let item = currentItem else { return nil }
        if let image = item.image {
            return LoadedPicture(image: image, data: nil, mimeType: nil)
        }
        return loaded[item.id]
    }

    private var activePicture: UIImage? {
        activeLoaded?.image
    }

    private var hasMultiple: Bool {
        items.count > 1
    }

    var body: some View {
        ZStack {
            Color.black
                .ignoresSafeArea()
            content
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            topBar
                .opacity(chromeVisible ? 1 : 0)
                .allowsHitTesting(chromeVisible)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let picture = activePicture {
                VStack(spacing: MiloTheme.Space.two) {
                    if copied {
                        Label("Copied to clipboard", systemImage: "checkmark.circle.fill")
                            .font(MiloTheme.Text.small)
                            .fontWeight(.semibold)
                            .foregroundStyle(.white)
                            .padding(.horizontal, MiloTheme.Space.four)
                            .padding(.vertical, MiloTheme.Space.two)
                            .glassEffect(.regular, in: Capsule())
                            .allowsHitTesting(false)
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                    bottomBar(for: picture)
                }
                .opacity(chromeVisible ? 1 : 0)
                .allowsHitTesting(chromeVisible)
            }
        }
        // The viewer is its own world: a picture is looked at, and what is drawn over it is
        // white whichever appearance the page behind wears.
        .preferredColorScheme(.dark)
        .sensoryFeedback(.success, trigger: copied, condition: { _, copied in copied })
        .sheet(isPresented: $sharing) {
            if let picture = activePicture {
                ActivitySheet(items: [picture])
            }
        }
        .onChange(of: index) { _, next in
            zoomScale = 1
            onIndexChange?(next)
        }
    }

    @ViewBuilder
    private var topBar: some View {
        HStack(spacing: MiloTheme.Space.two) {
            if zoomScale > PictureZoom.zoomedThreshold {
                Button {
                    resetToken += 1
                } label: {
                    Text(String(format: "%.1f×", zoomScale))
                        .font(MiloTheme.Text.base.monospacedDigit())
                        .fontWeight(.semibold)
                        .foregroundStyle(MiloTheme.foreground)
                        .padding(.horizontal, MiloTheme.Space.four)
                        .frame(height: 44)
                        .glassEffect(.regular.interactive(), in: Capsule())
                }
                .buttonStyle(PressableStyle())
                .accessibilityLabel("Reset zoom")
                .transition(.opacity.combined(with: .scale(scale: 0.9)))
            } else if hasMultiple || !activeAlt.isEmpty {
                HStack(spacing: MiloTheme.Space.two) {
                    if hasMultiple {
                        Text("\(index + 1) / \(items.count)")
                            .font(MiloTheme.Text.small.monospacedDigit())
                            .fontWeight(.semibold)
                            .foregroundStyle(MiloTheme.foreground.opacity(0.8))
                    }
                    if !activeAlt.isEmpty {
                        Text(activeAlt)
                            .font(MiloTheme.Text.base)
                            .fontWeight(.medium)
                            .foregroundStyle(MiloTheme.foreground)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .padding(.horizontal, MiloTheme.Space.four)
                .frame(height: 44)
                .glassEffect(.regular, in: Capsule())
                .allowsHitTesting(false)
                .transition(.opacity.combined(with: .scale(scale: 0.95)))
            }

            Spacer(minLength: 0)

            if activePicture != nil {
                Button {
                    sharing = true
                } label: {
                    Image(systemName: "square.and.arrow.up")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(MiloTheme.foreground)
                        .frame(width: 44, height: 44)
                        .glassEffect(.regular.interactive(), in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Share picture")
            }

            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(MiloTheme.foreground)
                    .frame(width: 44, height: 44)
                    .glassEffect(.regular.interactive(), in: Circle())
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close the picture")
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.top, MiloTheme.Space.two)
        .padding(.bottom, MiloTheme.Space.two)
        .animation(.easeInOut(duration: 0.2), value: zoomScale > PictureZoom.zoomedThreshold)
    }

    @ViewBuilder
    private func bottomBar(for picture: UIImage) -> some View {
        HStack(spacing: MiloTheme.Space.three) {
            Button {
                addToPrompt(picture)
            } label: {
                Label("Add to prompt", systemImage: "plus.bubble")
                    .font(MiloTheme.Text.base)
                    .fontWeight(.medium)
                    .foregroundStyle(MiloTheme.foreground)
                    .padding(.horizontal, MiloTheme.Space.four)
                    .frame(height: 44)
                    .glassEffect(.regular.interactive(), in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)

            Button {
                copyPicture(picture)
            } label: {
                Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                    .font(MiloTheme.Text.base)
                    .fontWeight(.medium)
                    .foregroundStyle(MiloTheme.foreground)
                    .padding(.horizontal, MiloTheme.Space.four)
                    .frame(height: 44)
                    .glassEffect(.regular.interactive(), in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.bottom, MiloTheme.Space.three)
    }

    @ViewBuilder
    private var content: some View {
        if hasMultiple {
            TabView(selection: $index) {
                ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                    page(for: item, isActive: idx == index)
                        .tag(idx)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .ignoresSafeArea()
        } else if let item = currentItem {
            page(for: item, isActive: true)
        }
    }

    @ViewBuilder
    private func page(for item: PictureItem, isActive: Bool) -> some View {
        Group {
            if let image = item.image {
                zoomView(for: image, alt: item.alt, isActive: isActive)
            } else if let entry = loaded[item.id] {
                zoomView(for: entry.image, alt: item.alt, isActive: isActive)
            } else if failedIds.contains(item.id) {
                Text("That picture could not be opened.")
                    .font(MiloTheme.Text.base)
                    .foregroundStyle(.white.opacity(0.75))
                    .multilineTextAlignment(.center)
                    .padding(MiloTheme.margin)
            } else {
                ProgressView()
                    .controlSize(.large)
                    .tint(.white)
            }
        }
        .task(id: item.id) {
            await load(item)
        }
    }

    private func zoomView(for picture: UIImage, alt: String, isActive: Bool) -> some View {
        ZoomingPicture(
            image: picture,
            resetToken: isActive ? resetToken : 0,
            onTap: { withAnimation(.easeInOut(duration: 0.2)) { chromeVisible.toggle() } },
            onZoomChange: { scale in
                if isActive { zoomScale = scale }
            }
        )
        .ignoresSafeArea()
        .accessibilityLabel(alt.isEmpty ? "Picture" : alt)
    }

    private func addToPrompt(_ picture: UIImage) {
        let alt = activeAlt
        let draft: AttachmentDraft?
        if let entry = activeLoaded,
           let data = entry.data,
           data.count <= AttachmentDraft.maxBytes,
           let resolved = Self.resolvedImageFormat(data: data, mimeType: entry.mimeType) {
            let name = Self.attachmentName(from: alt, defaultExtension: resolved.ext)
            draft = AttachmentDraft(name: name, mimeType: resolved.mimeType, data: data)
        } else if let png = picture.pngData(), png.count <= AttachmentDraft.maxBytes {
            let name = Self.attachmentName(from: alt, defaultExtension: "png")
            draft = AttachmentDraft(name: name, mimeType: "image/png", data: png)
        } else if let jpeg = picture.jpegData(compressionQuality: 0.9), jpeg.count <= AttachmentDraft.maxBytes {
            let name = Self.attachmentName(from: alt, defaultExtension: "jpg")
            draft = AttachmentDraft(name: name, mimeType: "image/jpeg", data: jpeg)
        } else {
            draft = nil
        }

        model.attachToPrompt(draft)
        dismiss()
    }

    private static func resolvedImageFormat(data: Data, mimeType: String?) -> (mimeType: String, ext: String)? {
        if let mime = mimeType?.lowercased(), mime.hasPrefix("image/") {
            let rawExt = String(mime.split(separator: "/").last ?? "png")
            let ext = rawExt == "jpeg" ? "jpg" : rawExt
            return (mime, ext)
        }
        let bytes = [UInt8](data.prefix(12))
        if bytes.starts(with: [0x89, 0x50, 0x4E, 0x47]) {
            return ("image/png", "png")
        }
        if bytes.starts(with: [0xFF, 0xD8, 0xFF]) {
            return ("image/jpeg", "jpg")
        }
        if bytes.starts(with: [0x47, 0x49, 0x46, 0x38]) {
            return ("image/gif", "gif")
        }
        if bytes.count >= 12,
           bytes[0...3] == [0x52, 0x49, 0x46, 0x46],
           bytes[8...11] == [0x57, 0x45, 0x42, 0x50] {
            return ("image/webp", "webp")
        }
        return nil
    }

    private static func attachmentName(from alt: String, defaultExtension ext: String) -> String {
        let trimmed = alt.trimmingCharacters(in: .whitespacesAndNewlines)
        let imageExtensions = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif"]
        let currentExt = (trimmed as NSString).pathExtension.lowercased()
        if !trimmed.isEmpty, imageExtensions.contains(currentExt), !trimmed.contains("/") {
            return trimmed
        }
        return "picture.\(ext)"
    }

    private func copyPicture(_ picture: UIImage) {
        UIPasteboard.general.image = picture
        copyResetTask?.cancel()
        withAnimation(.easeInOut(duration: 0.15)) { copied = true }
        copyResetTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            guard !Task.isCancelled else { return }
            withAnimation(.easeInOut(duration: 0.15)) { copied = false }
        }
    }

    private func load(_ item: PictureItem) async {
        if item.image != nil || loaded[item.id] != nil { return }
        guard let url = item.url else {
            failedIds.insert(item.id)
            return
        }
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            guard let status = (response as? HTTPURLResponse)?.statusCode,
                  (200..<300).contains(status),
                  let picture = UIImage(data: data)
            else {
                failedIds.insert(item.id)
                return
            }
            failedIds.remove(item.id)
            loaded[item.id] = LoadedPicture(image: picture, data: data, mimeType: response.mimeType)
        } catch {
            guard !Task.isCancelled else { return }
            failedIds.insert(item.id)
        }
    }
}

/// The picture under the fingers. `UIScrollView` is the platform's own zooming, so the
/// pinch, the pan around it once zoomed and the bounce at the edges are its own. While
/// unzoomed, scrolling stays disabled so the system zoom transition's interactive
/// swipe-to-dismiss gesture handles pulling the picture back into its thumbnail.
private struct ZoomingPicture: UIViewRepresentable {
    let image: UIImage
    let resetToken: Int
    let onTap: () -> Void
    let onZoomChange: (CGFloat) -> Void

    func makeUIView(context: Context) -> PictureZoom {
        let view = PictureZoom()
        view.show(image)
        view.resetToken = resetToken
        view.onTap = onTap
        view.onZoomChange = onZoomChange
        return view
    }

    func updateUIView(_ view: PictureZoom, context: Context) {
        view.show(image)
        if view.resetToken != resetToken {
            view.resetToken = resetToken
            view.resetZoom(animated: true)
        }
        view.onTap = onTap
        view.onZoomChange = onZoomChange
    }
}

private final class PictureZoom: UIView, UIScrollViewDelegate {
    static let zoomedThreshold: CGFloat = 1.01

    private let scroll = UIScrollView()
    private let photo = UIImageView()
    /// The size the photo takes before any zoom, kept apart from its frame: zooming writes
    /// the frame through the transform, so reading it back would look like a new fit.
    private var fitted: CGSize = .zero

    var resetToken = 0
    var onTap: (() -> Void)?
    var onZoomChange: ((CGFloat) -> Void)?

    init() {
        super.init(frame: .zero)
        backgroundColor = .clear

        scroll.delegate = self
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 6
        scroll.bouncesZoom = true
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.panGestureRecognizer.isEnabled = false
        addSubview(scroll)

        photo.contentMode = .scaleAspectFit
        photo.isUserInteractionEnabled = false
        scroll.addSubview(photo)

        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(zoomed(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)

        // A single tap toggles the viewer controls, waiting for a second tap that would zoom.
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        tap.require(toFail: doubleTap)
        addGestureRecognizer(tap)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    func show(_ image: UIImage) {
        guard photo.image !== image else { return }
        photo.image = image
        fitted = .zero
        setNeedsLayout()
    }

    func resetZoom(animated: Bool) {
        scroll.setZoomScale(1, animated: animated)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scroll.frame = bounds
        guard let image = photo.image, bounds.width > 0, bounds.height > 0 else { return }

        let fit = image.size.fitted(in: bounds.size)
        if fit != fitted {
            fitted = fit
            let resolutionScale = max(image.size.width / fit.width, image.size.height / fit.height)
            scroll.maximumZoomScale = min(12, max(6, resolutionScale * 2))
            scroll.zoomScale = 1
            scroll.panGestureRecognizer.isEnabled = false
            photo.transform = .identity
            photo.frame = CGRect(origin: .zero, size: fit)
            scroll.contentSize = fit
            onZoomChange?(1)
        }
        centre()
    }

    /// Where the picture sits when it is smaller than the screen, and what keeps it in the
    /// middle while it is being zoomed in either direction.
    private func centre() {
        guard fitted.width > 0, fitted.height > 0 else { return }
        let wide = fitted.width * scroll.zoomScale
        let tall = fitted.height * scroll.zoomScale
        scroll.contentInset = UIEdgeInsets(
            top: max(0, (bounds.height - tall) / 2),
            left: max(0, (bounds.width - wide) / 2),
            bottom: max(0, (bounds.height - tall) / 2),
            right: max(0, (bounds.width - wide) / 2)
        )
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        photo
    }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        // A finger on a zoomed picture is moving around it; at 1x, let the system
        // zoom-transition pan gesture handle interactive dismissal.
        let zoomed = scrollView.zoomScale > Self.zoomedThreshold
        scrollView.panGestureRecognizer.isEnabled = zoomed
        centre()
        onZoomChange?(scrollView.zoomScale)
    }

    @objc private func zoomed(_ gesture: UITapGestureRecognizer) {
        guard scroll.zoomScale <= Self.zoomedThreshold else {
            scroll.setZoomScale(1, animated: true)
            return
        }
        let raw = gesture.location(in: photo)
        let at = CGPoint(
            x: min(max(0, raw.x), photo.bounds.width),
            y: min(max(0, raw.y), photo.bounds.height)
        )
        let target = min(scroll.maximumZoomScale, 2.5)
        let size = CGSize(width: bounds.width / target, height: bounds.height / target)
        scroll.zoom(
            to: CGRect(x: at.x - size.width / 2, y: at.y - size.height / 2,
                       width: size.width, height: size.height),
            animated: true
        )
    }

    @objc private func tapped() {
        onTap?()
    }
}

private struct ActivitySheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

private extension CGSize {
    /// The size this takes inside a box, keeping its own shape.
    func fitted(in box: CGSize) -> CGSize {
        guard width > 0, height > 0, box.width > 0, box.height > 0 else { return .zero }
        let scale = min(box.width / width, box.height / height)
        return CGSize(width: width * scale, height: height * scale)
    }
}
