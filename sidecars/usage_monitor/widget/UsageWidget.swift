import AppKit
import CoreGraphics
import Foundation

// MARK: - Protocol Models

struct StateMessage: Codable, Sendable {
    let type: String?
    let usage: UsageData?
    let settings: WidgetSettings?
    let limits: UILimits?
    let burnRates: [String: BurnRate]?
    let meta: UsageMeta?
}

struct UILimits: Codable, Sendable {
    let hudMinWidth: Double?
    let hudMaxWidth: Double?
    let hudMinHeight: Double?
    let hudMaxHeight: Double?
    let popoverMinWidth: Double?
    let popoverMaxWidth: Double?
    let healthOk: Double?
    let healthWarn: Double?
}

struct UsageData: Codable, Sendable {
    let description: String?
    let groups: [UsageGroup]
}

struct UsageGroup: Codable, Sendable {
    let name: String
    let description: String?
    let models: [String]?
    let buckets: [UsageBucket]
}

struct UsageBucket: Codable, Sendable {
    let id: String
    let name: String
    let description: String?
    let window: String
    let remaining_fraction: Double
    let used_fraction: Double
    let remaining_pct: Int?
    let used_pct: Int?
    let reset_time: String?
}

struct WidgetSettings: Codable, Sendable {
    let widgetEnabled: Bool?
    let displayMode: String?
    let resetFormat: String?
    let barStyle: String?
    let primaryBucketId: String?
    let pollIntervalSec: Int?
    let widgetPosition: SavedPosition?
    let widgetSize: SavedSize?
    let popoverWidth: Double?
}

struct SavedPosition: Codable, Sendable {
    let rx: Double
    let ry: Double
}

struct SavedSize: Codable, Sendable {
    let width: Double
    let height: Double
}

struct BurnRate: Codable, Sendable {
    let pctPerHour: Double
    let hoursUntilEmpty: Double?
    let windowHours: Double?
}

struct UsageMeta: Codable, Sendable {
    let lastUpdated: String?
    let stale: Bool?
    let refreshing: Bool?
    let error: String?
}

// MARK: - Action Sender (stdout NDJSON to main.mjs)

func emitAction(_ dict: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: dict),
          var str = String(data: data, encoding: .utf8) else { return }
    str.append("\n")
    if let bytes = str.data(using: .utf8) {
        try? FileHandle.standardOutput.write(contentsOf: bytes)
    }
}

// MARK: - Formatting & Colors

enum BarStyle: String {
    case classic
    case mono

    static func from(_ raw: String?) -> BarStyle {
        raw == "mono" ? .mono : .classic
    }
}

func healthColor(remaining: Double, style: BarStyle = .classic, limits: UILimits? = nil) -> NSColor {
    let okThreshold = limits?.healthOk ?? 0.50
    let warnThreshold = limits?.healthWarn ?? 0.20
    if remaining > okThreshold {
        if style == .mono {
            return NSColor.labelColor.withAlphaComponent(0.92)
        }
        return NSColor(calibratedRed: 0.06, green: 0.82, blue: 0.48, alpha: 1.0) // crisp emerald
    } else if remaining > warnThreshold {
        return NSColor(calibratedRed: 0.94, green: 0.71, blue: 0.00, alpha: 1.0) // rich golden amber
    } else {
        return NSColor(calibratedRed: 0.95, green: 0.36, blue: 0.36, alpha: 1.0) // coral red
    }
}

func shortGroupName(_ name: String) -> String {
    var s = name
    if let r = s.range(of: #"\s+models?$"#, options: [.regularExpression, .caseInsensitive]) {
        s.removeSubrange(r)
    }
    s = s.replacingOccurrences(of: " and ", with: " & ", options: .caseInsensitive)
    return s.trimmingCharacters(in: .whitespacesAndNewlines)
}

func resolveGroupDisplayName(_ group: UsageGroup) -> String {
    let lower = group.name.lowercased()
    if lower.contains("claude") && lower.contains("gpt") {
        let models = group.models ?? []
        let hasClaude = models.contains { $0.lowercased().contains("claude") }
        let hasGpt = models.contains { m in
            let l = m.lowercased()
            return l.contains("gpt") || l.contains("openai")
        }
        if hasClaude && !hasGpt { return "Claude" }
        if hasGpt && !hasClaude { return "GPT" }
        return "Claude & GPT"
    }
    return shortGroupName(group.name)
}

@MainActor
private enum Formatters {
    static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    static let isoBasic: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()
    static let timeOnly: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale.autoupdatingCurrent
        f.setLocalizedDateFormatFromTemplate("jmm")
        return f
    }()
    static let dateTime: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale.autoupdatingCurrent
        f.setLocalizedDateFormatFromTemplate("MMMdjmm")
        return f
    }()
}

@MainActor
func parseISO8601(_ iso: String?) -> Date? {
    guard let iso, !iso.isEmpty else { return nil }
    if let d = Formatters.isoFractional.date(from: iso) { return d }
    return Formatters.isoBasic.date(from: iso)
}

@MainActor
func formatCompactCountdown(_ iso: String?) -> String {
    guard let date = parseISO8601(iso) else { return "—" }
    let diff = Int(date.timeIntervalSinceNow)
    if diff <= 0 { return "soon" }
    let days = diff / 86400
    let hours = (diff % 86400) / 3600
    let mins = (diff % 3600) / 60
    if days > 0 { return "\(days)d \(hours)h" }
    if hours > 0 { return "\(hours)h \(mins)m" }
    return "\(mins)m"
}

@MainActor
func formatCompactAgo(_ iso: String?) -> String {
    guard let date = parseISO8601(iso) else { return "Loading…" }
    let sec = max(0, Int(-date.timeIntervalSinceNow))
    if sec < 10 { return "Updated just now" }
    if sec < 60 { return "Updated \(sec)s ago" }
    let min = sec / 60
    if min < 60 { return "Updated \(min)m ago" }
    return "Updated \(min / 60)h ago"
}

@MainActor
func formatResetShort(_ iso: String?) -> String {
    guard let date = parseISO8601(iso) else { return "" }
    let fmt = Calendar.current.isDateInToday(date) ? Formatters.timeOnly : Formatters.dateTime
    return fmt.string(from: date)
}

func orderedBuckets(_ buckets: [UsageBucket]) -> [UsageBucket] {
    buckets.enumerated().sorted { lhs, rhs in
        let lRank = lhs.element.window == "5h" ? 0 : (lhs.element.window == "weekly" ? 1 : 2)
        let rRank = rhs.element.window == "5h" ? 0 : (rhs.element.window == "weekly" ? 1 : 2)
        if lRank != rRank { return lRank < rRank }
        return lhs.offset < rhs.offset
    }.map(\.element)
}

func selectPrimaryBucket(from state: StateMessage?) -> (group: UsageGroup, bucket: UsageBucket)? {
    guard let groups = state?.usage?.groups, !groups.isEmpty else { return nil }
    var all: [(UsageGroup, UsageBucket)] = []
    for g in groups {
        for b in orderedBuckets(g.buckets) {
            all.append((g, b))
        }
    }
    guard !all.isEmpty else { return nil }
    let pref = state?.settings?.primaryBucketId ?? "gemini-5h"
    if pref == "lowest-5h" {
        let fiveHours = all.filter { $0.1.window == "5h" }
        let pool = fiveHours.isEmpty ? all : fiveHours
        return pool.min(by: { $0.1.remaining_fraction < $1.1.remaining_fraction })
    }
    if pref == "lowest-weekly" {
        let weeklies = all.filter { $0.1.window == "weekly" }
        let pool = weeklies.isEmpty ? all : weeklies
        return pool.min(by: { $0.1.remaining_fraction < $1.1.remaining_fraction })
    }
    if let match = all.first(where: { $0.1.id == pref }) {
        return match
    }
    if let first5h = all.first(where: { $0.1.window == "5h" }) {
        return first5h
    }
    return all.first
}

func makeUsageMonitorIconImage() -> NSImage {
    let size = NSSize(width: 64, height: 64)
    return NSImage(size: size, flipped: true) { rect in
        let s = rect.width / 128.0
        guard let cg = NSGraphicsContext.current?.cgContext else { return false }
        cg.saveGState()
        cg.scaleBy(x: s, y: s)

        // Rounded squircle container with ~10% transparent margin (matches assets/logo.svg)
        let box = NSRect(x: 12, y: 12, width: 104, height: 104)
        let boxPath = NSBezierPath(roundedRect: box, xRadius: 25, yRadius: 25)
        if let bgGrad = NSGradient(
            starting: NSColor(srgbRed: 0.133, green: 0.153, blue: 0.212, alpha: 1.0),
            ending: NSColor(srgbRed: 0.067, green: 0.078, blue: 0.110, alpha: 1.0)
        ) {
            bgGrad.draw(in: boxPath, angle: 45)
        }
        cg.saveGState()
        boxPath.addClip()
        if let sheen = NSGradient(
            starting: NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.14),
            ending: NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.0)
        ) {
            sheen.draw(in: NSRect(x: 12, y: 12, width: 104, height: 56), angle: 90)
        }
        cg.restoreGState()

        let border = NSBezierPath(roundedRect: NSRect(x: 13, y: 13, width: 102, height: 102), xRadius: 24, yRadius: 24)
        border.lineWidth = 2.0
        NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.16).setStroke()
        border.stroke()

        // Live status dot
        NSColor(srgbRed: 0.063, green: 0.816, blue: 0.478, alpha: 0.22).setFill()
        NSBezierPath(ovalIn: NSRect(x: 88, y: 22, width: 16, height: 16)).fill()
        NSColor(srgbRed: 0.063, green: 0.816, blue: 0.478, alpha: 1.0).setFill()
        NSBezierPath(ovalIn: NSRect(x: 91.5, y: 25.5, width: 9, height: 9)).fill()

        // 3 stacked quota bars (amber, emerald, blue-cyan)
        let bars: [(y: CGFloat, w: CGFloat, c1: NSColor, c2: NSColor)] = [
            (42, 38, NSColor(srgbRed: 0.961, green: 0.620, blue: 0.043, alpha: 1), NSColor(srgbRed: 0.980, green: 0.800, blue: 0.082, alpha: 1)),
            (63, 62, NSColor(srgbRed: 0.063, green: 0.725, blue: 0.506, alpha: 1), NSColor(srgbRed: 0.204, green: 0.827, blue: 0.600, alpha: 1)),
            (84, 50, NSColor(srgbRed: 0.231, green: 0.510, blue: 0.965, alpha: 1), NSColor(srgbRed: 0.133, green: 0.827, blue: 0.933, alpha: 1)),
        ]
        for b in bars {
            NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.14).setFill()
            NSBezierPath(roundedRect: NSRect(x: 28, y: b.y, width: 72, height: 11), xRadius: 5.5, yRadius: 5.5).fill()
            let fillPath = NSBezierPath(roundedRect: NSRect(x: 28, y: b.y, width: b.w, height: 11), xRadius: 5.5, yRadius: 5.5)
            NSGradient(starting: b.c1, ending: b.c2)?.draw(in: fillPath, angle: 0)
        }

        cg.restoreGState()
        return true
    }
}

func loadOfficialLogoImage() -> NSImage? {
    let args = CommandLine.arguments
    if let idx = args.firstIndex(of: "--logo"), idx + 1 < args.count {
        if let img = NSImage(contentsOfFile: args[idx + 1]) {
            return img
        }
    }
    let exeURL = URL(fileURLWithPath: args[0]).resolvingSymlinksInPath()
    let relURL = exeURL
        .deletingLastPathComponent() // bin
        .deletingLastPathComponent() // usage_monitor
        .deletingLastPathComponent() // sidecars
        .deletingLastPathComponent() // plugin root
        .appendingPathComponent("assets/gemini-logo.png")
    return NSImage(contentsOfFile: relURL.path)
}

// MARK: - Antigravity Window Tracker

func resolveAntigravityBundleID() -> String {
    let args = CommandLine.arguments
    if let idx = args.firstIndex(of: "--bundle-id"), idx + 1 < args.count {
        let val = args[idx + 1].trimmingCharacters(in: .whitespacesAndNewlines)
        if !val.isEmpty { return val }
    }
    if let envVal = ProcessInfo.processInfo.environment["AGY_BUNDLE_ID"]?.trimmingCharacters(in: .whitespacesAndNewlines),
       !envVal.isEmpty {
        return envVal
    }
    return "com.google.antigravity"
}

let ANTIGRAVITY_BUNDLE_ID = resolveAntigravityBundleID()

struct AntigravityWindowTracker {
    /// Returns true if Antigravity is currently the active frontmost app (or our non-activating panel is active).
    static func isAntigravityFrontmost() -> Bool {
        guard let front = NSWorkspace.shared.frontmostApplication else { return false }
        if front.bundleIdentifier == ANTIGRAVITY_BUNDLE_ID { return true }
        if front.processIdentifier == ProcessInfo.processInfo.processIdentifier { return true }
        return false
    }

    /// Returns the frontmost on-screen Antigravity main window rect in AppKit coordinates (bottom-left origin),
    /// or nil if Antigravity has no visible window.
    static func activeAntigravityWindowFrame() -> NSRect? {
        let agApps = NSRunningApplication.runningApplications(withBundleIdentifier: ANTIGRAVITY_BUNDLE_ID)
        let pids = Set(agApps.map { $0.processIdentifier })
        guard !pids.isEmpty else { return nil }

        guard let list = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return nil
        }

        // CoreGraphics origin (0,0) is top-left of the primary screen (screens[0]).
        let primaryHeight = NSScreen.screens.first?.frame.height ?? 900

        // CGWindowListCopyWindowInfo returns windows in front-to-back order.
        // Pick the frontmost normal-layer (layer == 0) Antigravity window of reasonable size.
        for info in list {
            guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, pids.contains(pid) else { continue }
            let layer = info[kCGWindowLayer as String] as? Int ?? -1
            if layer != 0 { continue }
            let alpha = info[kCGWindowAlpha as String] as? Double ?? 1.0
            if alpha <= 0.01 { continue }
            guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
                  let cgRect = CGRect(dictionaryRepresentation: boundsDict) else {
                continue
            }
            if cgRect.width < 240 || cgRect.height < 180 { continue }

            return NSRect(
                x: cgRect.origin.x,
                y: primaryHeight - cgRect.origin.y - cgRect.height,
                width: cgRect.width,
                height: cgRect.height
            )
        }
        return nil
    }
}

// MARK: - Capsule Progress Bar View

final class UsageBarView: NSView {
    var fraction: Double = 0 {
        didSet { needsDisplay = true }
    }
    var fillColor: NSColor = healthColor(remaining: 1.0) {
        didSet { needsDisplay = true }
    }
    var indeterminate: Bool = false {
        didSet { needsDisplay = true }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let rect = bounds
        let radius = rect.height / 2.0
        let trackPath = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
        NSColor.labelColor.withAlphaComponent(0.15).setFill()
        trackPath.fill()

        let clamped = max(0.0, min(1.0, fraction))
        if indeterminate {
            let w = rect.width * 0.35
            let barRect = NSRect(x: (rect.width - w) / 2.0, y: 0, width: w, height: rect.height)
            let p = NSBezierPath(roundedRect: barRect, xRadius: radius, yRadius: radius)
            NSColor.secondaryLabelColor.withAlphaComponent(0.45).setFill()
            p.fill()
            return
        }

        if clamped > 0 {
            let fillW = max(rect.height, rect.width * CGFloat(clamped))
            let barRect = NSRect(x: 0, y: 0, width: min(rect.width, fillW), height: rect.height)
            let fillPath = NSBezierPath(roundedRect: barRect, xRadius: radius, yRadius: radius)
            fillColor.setFill()
            fillPath.fill()
        }
    }
}

// MARK: - Collapsed Horizontal Capsule HUD (Variation 2, Resizable & Draggable)

struct ResizeEdges: OptionSet {
    let rawValue: Int
    static let left   = ResizeEdges(rawValue: 1 << 0)
    static let right  = ResizeEdges(rawValue: 1 << 1)
    static let bottom = ResizeEdges(rawValue: 1 << 2)
    static let top    = ResizeEdges(rawValue: 1 << 3)
}

final class HUDCapsuleView: NSView {
    private let fx = NSVisualEffectView()
    private let logoImageView = NSImageView()
    private let barView = UsageBarView()
    private let pctLabel = NSTextField(labelWithString: "—")
    private let statusDot = NSView()

    var onHoverChange: ((Bool) -> Void)?
    var onMouseDown: (() -> Void)?
    var onDragMove: ((NSPoint) -> Void)?
    var onDragEnd: ((NSPoint) -> Void)?
    var onResizeFrame: ((NSRect) -> Void)?
    var onResizeEnd: ((NSRect) -> Void)?
    var onContextMenu: ((NSEvent) -> Void)?

    var minSize = NSSize(width: 104, height: 26)
    var maxSize = NSSize(width: 320, height: 48)
    private let edgeGrabH: CGFloat = 7
    private let edgeGrabV: CGFloat = 5

    private var dragStartMouse: NSPoint?
    private var dragStartFrame: NSRect?
    private var activeResizeEdges: ResizeEdges = []
    private var isInteracting = false
    private var pushedCursor = false

    init(frame frameRect: NSRect, logo: NSImage?) {
        super.init(frame: frameRect)
        wantsLayer = true
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
        setAccessibilityLabel("Antigravity usage")
        setupSubviews(logo: logo)
    }

    func applyLimits(_ limits: UILimits?) {
        minSize = NSSize(
            width: CGFloat(limits?.hudMinWidth ?? 104),
            height: CGFloat(limits?.hudMinHeight ?? 26)
        )
        maxSize = NSSize(
            width: CGFloat(limits?.hudMaxWidth ?? 320),
            height: CGFloat(limits?.hudMaxHeight ?? 48)
        )
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) not supported") }

    // Allow immediate click+drag/resize even when panel is non-activating,
    // and intercept all clicks on child views (logo, bar, label).
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        return bounds.contains(local) ? self : nil
    }

    private func setupSubviews(logo: NSImage?) {
        fx.frame = bounds
        fx.autoresizingMask = [.width, .height]
        fx.material = .hudWindow
        fx.blendingMode = .behindWindow
        fx.state = .active
        fx.wantsLayer = true
        fx.layer?.masksToBounds = true
        fx.layer?.borderWidth = 1
        fx.layer?.borderColor = NSColor.labelColor.withAlphaComponent(0.14).cgColor
        addSubview(fx)

        logoImageView.imageScaling = .scaleProportionallyUpOrDown
        logoImageView.image = logo

        pctLabel.alignment = .right
        pctLabel.textColor = .labelColor

        statusDot.wantsLayer = true
        statusDot.layer?.cornerRadius = 2.0
        statusDot.isHidden = true

        fx.addSubview(logoImageView)
        fx.addSubview(barView)
        fx.addSubview(pctLabel)
        fx.addSubview(statusDot)
        layoutSubviewsProportionally()
    }

    override func layout() {
        super.layout()
        layoutSubviewsProportionally()
    }

    private func layoutSubviewsProportionally() {
        let w = bounds.width
        let h = bounds.height
        fx.frame = bounds
        fx.layer?.cornerRadius = h / 2.0

        let padL = max(8, round(h * 0.28))
        let padR = max(9, round(h * 0.31))
        let logoSide = max(14, round(h * 0.56))
        let barH = max(4.0, (h * 0.17 * 2).rounded() / 2.0)
        let fontSize = max(10.0, (h * 0.36 * 2).rounded() / 2.0)

        pctLabel.font = NSFont.monospacedDigitSystemFont(ofSize: fontSize, weight: .semibold)
        let pctW = max(30, ceil(fontSize * 3.1))
        let pctH = ceil(fontSize * 1.25)

        let gapL: CGFloat = 7
        let gapR: CGFloat = 6
        let barX = padL + logoSide + gapL
        let barW = max(22, w - barX - gapR - pctW - padR)

        logoImageView.frame = NSRect(x: padL, y: (h - logoSide) / 2.0, width: logoSide, height: logoSide)
        barView.frame = NSRect(x: barX, y: (h - barH) / 2.0, width: barW, height: barH)
        pctLabel.frame = NSRect(x: w - padR - pctW, y: (h - pctH) / 2.0 - 0.5, width: pctW, height: pctH)
        statusDot.frame = NSRect(x: w - padR + 1, y: h - 9, width: 4, height: 4)
    }

    private func resizeEdges(at localPoint: NSPoint) -> ResizeEdges {
        var edges: ResizeEdges = []
        if localPoint.x <= edgeGrabH { edges.insert(.left) }
        else if localPoint.x >= bounds.width - edgeGrabH { edges.insert(.right) }
        if localPoint.y <= edgeGrabV { edges.insert(.bottom) }
        else if localPoint.y >= bounds.height - edgeGrabV { edges.insert(.top) }
        return edges
    }

    override func resetCursorRects() {
        let w = bounds.width
        let h = bounds.height
        let eh = edgeGrabH
        let ev = edgeGrabV

        // Center drag region
        addCursorRect(NSRect(x: eh, y: ev, width: max(0, w - eh * 2), height: max(0, h - ev * 2)), cursor: .openHand)
        // Left & right width resize handles
        addCursorRect(NSRect(x: 0, y: 0, width: eh, height: h), cursor: .resizeLeftRight)
        addCursorRect(NSRect(x: max(0, w - eh), y: 0, width: eh, height: h), cursor: .resizeLeftRight)
        // Top & bottom height resize handles
        addCursorRect(NSRect(x: eh, y: 0, width: max(0, w - eh * 2), height: ev), cursor: .resizeUpDown)
        addCursorRect(NSRect(x: eh, y: max(0, h - ev), width: max(0, w - eh * 2), height: ev), cursor: .resizeUpDown)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) {
        if !isInteracting {
            onHoverChange?(true)
        }
    }

    override func mouseExited(with event: NSEvent) {
        onHoverChange?(false)
    }

    override func mouseDown(with event: NSEvent) {
        guard let win = window else { return }
        let local = convert(event.locationInWindow, from: nil)
        activeResizeEdges = resizeEdges(at: local)
        dragStartMouse = NSEvent.mouseLocation
        dragStartFrame = win.frame
        isInteracting = false
        onMouseDown?()

        if !pushedCursor {
            if activeResizeEdges.contains(.left) || activeResizeEdges.contains(.right) {
                NSCursor.resizeLeftRight.push()
            } else if activeResizeEdges.contains(.top) || activeResizeEdges.contains(.bottom) {
                NSCursor.resizeUpDown.push()
            } else {
                NSCursor.closedHand.push()
            }
            pushedCursor = true
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard let startMouse = dragStartMouse, let startFrame = dragStartFrame else { return }
        let cur = NSEvent.mouseLocation
        let dx = cur.x - startMouse.x
        let dy = cur.y - startMouse.y
        if !isInteracting && hypot(dx, dy) > 2 {
            isInteracting = true
        }
        guard isInteracting else { return }

        if activeResizeEdges.isEmpty {
            onDragMove?(NSPoint(x: startFrame.origin.x + dx, y: startFrame.origin.y + dy))
        } else {
            var next = startFrame
            if activeResizeEdges.contains(.right) {
                next.size.width = max(minSize.width, min(maxSize.width, startFrame.width + dx))
            } else if activeResizeEdges.contains(.left) {
                let newW = max(minSize.width, min(maxSize.width, startFrame.width - dx))
                next.origin.x = startFrame.maxX - newW
                next.size.width = newW
            }
            if activeResizeEdges.contains(.top) {
                next.size.height = max(minSize.height, min(maxSize.height, startFrame.height + dy))
            } else if activeResizeEdges.contains(.bottom) {
                let newH = max(minSize.height, min(maxSize.height, startFrame.height - dy))
                next.origin.y = startFrame.maxY - newH
                next.size.height = newH
            }
            onResizeFrame?(next)
        }
    }

    override func mouseUp(with event: NSEvent) {
        if pushedCursor {
            NSCursor.pop()
            pushedCursor = false
        }
        let wasResizing = !activeResizeEdges.isEmpty
        let interacted = isInteracting
        defer {
            dragStartMouse = nil
            dragStartFrame = nil
            activeResizeEdges = []
            isInteracting = false
        }
        if interacted, let win = window {
            if wasResizing {
                onResizeEnd?(win.frame)
            } else {
                onDragEnd?(win.frame.origin)
            }
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        onMouseDown?()
        onContextMenu?(event)
    }

    func invalidateCursorRectsForResize() {
        window?.invalidateCursorRects(for: self)
    }

    func cancelDragIfNeeded() {
        if pushedCursor {
            NSCursor.pop()
            pushedCursor = false
        }
        dragStartMouse = nil
        dragStartFrame = nil
        activeResizeEdges = []
        isInteracting = false
    }

    func update(state: StateMessage?) {
        let mode = (state?.settings?.displayMode == "used") ? "used" : "remaining"
        let style = BarStyle.from(state?.settings?.barStyle)

        if let primary = selectPrimaryBucket(from: state) {
            let b = primary.bucket
            let frac = (mode == "used") ? b.used_fraction : b.remaining_fraction
            let pct = Int((frac * 100.0).rounded())
            barView.indeterminate = false
            barView.fraction = frac
            barView.fillColor = healthColor(remaining: b.remaining_fraction, style: style, limits: state?.limits)
            pctLabel.stringValue = "\(pct)%"
            let gName = resolveGroupDisplayName(primary.group)
            let wName = b.window == "weekly" ? "Weekly" : (b.window == "5h" ? "5-hour" : b.name)
            let modeWord = (mode == "used") ? "used" : "left"
            setAccessibilityLabel("Antigravity usage: \(gName) \(wName), \(pct)% \(modeWord)")
        } else if state?.meta?.error != nil {
            barView.indeterminate = false
            barView.fraction = 0
            pctLabel.stringValue = "!"
            setAccessibilityLabel("Antigravity usage: error fetching quota")
        } else {
            barView.indeterminate = true
            pctLabel.stringValue = "…"
            setAccessibilityLabel("Antigravity usage: loading quota")
        }

        if state?.meta?.error != nil {
            statusDot.isHidden = false
            statusDot.layer?.backgroundColor = NSColor.systemRed.cgColor
        } else if state?.meta?.stale == true {
            statusDot.isHidden = false
            statusDot.layer?.backgroundColor = NSColor.systemOrange.cgColor
        } else if state?.meta?.refreshing == true {
            statusDot.isHidden = false
            statusDot.layer?.backgroundColor = NSColor.systemBlue.cgColor
        } else {
            statusDot.isHidden = true
        }
    }
}

// MARK: - Compact Exact-Height Hover Detail Card (Variation 5, stacked rows)

final class PopoverContentView: NSView {
    override var isFlipped: Bool { true }

    private let fx = NSVisualEffectView()
    private let contentContainer = FlippedView()
    private let logoImage: NSImage?

    var onHoverChange: ((Bool) -> Void)?
    var onToggleResetFormat: (() -> Void)?
    var onToggleMode: (() -> Void)?
    var onRefresh: (() -> Void)?
    var onResizeWidth: ((CGFloat) -> Void)?
    var onResizeWidthEnd: ((CGFloat) -> Void)?

    var minPopoverW: CGFloat = 236
    var maxPopoverW: CGFloat = 440
    private let edgeGrab: CGFloat = 7

    func applyLimits(_ limits: UILimits?) {
        minPopoverW = CGFloat(limits?.popoverMinWidth ?? 236)
        maxPopoverW = CGFloat(limits?.popoverMaxWidth ?? 440)
    }
    private var resizeStartMouseX: CGFloat?
    private var resizeStartWidth: CGFloat?
    private var resizeFromLeft = false
    private var pushedResizeCursor = false

    private let padX: CGFloat = 13
    private let padTop: CGFloat = 11
    private let padBottom: CGFloat = 12
    private let textRowH: CGFloat = 15
    private let barH: CGFloat = 5.5
    private let barGap: CGFloat = 5.5
    private let itemGap: CGFloat = 11

    init(frame frameRect: NSRect, logo: NSImage?) {
        self.logoImage = logo
        super.init(frame: frameRect)
        wantsLayer = true

        fx.frame = bounds
        fx.autoresizingMask = [.width, .height]
        fx.material = .popover
        fx.blendingMode = .behindWindow
        fx.state = .active
        fx.wantsLayer = true
        fx.layer?.cornerRadius = 13
        fx.layer?.masksToBounds = true
        fx.layer?.borderWidth = 1
        fx.layer?.borderColor = NSColor.labelColor.withAlphaComponent(0.14).cgColor
        addSubview(fx)

        contentContainer.frame = bounds
        contentContainer.autoresizingMask = [.width, .height]
        fx.addSubview(contentContainer)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) not supported") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func resetCursorRects() {
        addCursorRect(NSRect(x: 0, y: 0, width: edgeGrab, height: bounds.height), cursor: .resizeLeftRight)
        addCursorRect(NSRect(x: max(0, bounds.width - edgeGrab), y: 0, width: edgeGrab, height: bounds.height), cursor: .resizeLeftRight)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        if bounds.contains(local), (local.x <= edgeGrab || local.x >= bounds.width - edgeGrab) {
            return self
        }
        return super.hitTest(point)
    }

    override func mouseDown(with event: NSEvent) {
        let local = convert(event.locationInWindow, from: nil)
        guard local.x <= edgeGrab || local.x >= bounds.width - edgeGrab else {
            super.mouseDown(with: event)
            return
        }
        resizeFromLeft = local.x <= edgeGrab
        resizeStartMouseX = NSEvent.mouseLocation.x
        resizeStartWidth = bounds.width
        if !pushedResizeCursor {
            NSCursor.resizeLeftRight.push()
            pushedResizeCursor = true
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard let startX = resizeStartMouseX, let startW = resizeStartWidth else { return }
        let dx = NSEvent.mouseLocation.x - startX
        let rawW = resizeFromLeft ? (startW - dx) : (startW + dx)
        let clampedW = max(minPopoverW, min(maxPopoverW, rawW))
        onResizeWidth?(clampedW)
    }

    override func mouseUp(with event: NSEvent) {
        if pushedResizeCursor {
            NSCursor.pop()
            pushedResizeCursor = false
        }
        if resizeStartWidth != nil {
            resizeStartMouseX = nil
            resizeStartWidth = nil
            onResizeWidthEnd?(bounds.width)
        }
    }

    func cancelResizeIfNeeded() {
        if pushedResizeCursor {
            NSCursor.pop()
            pushedResizeCursor = false
        }
        resizeStartMouseX = nil
        resizeStartWidth = nil
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
    }

    override func mouseEntered(with event: NSEvent) {
        onHoverChange?(true)
    }

    override func mouseExited(with event: NSEvent) {
        onHoverChange?(false)
    }

    @objc private func resetFormatClicked() {
        onToggleResetFormat?()
    }

    @objc private func modeClicked() {
        onToggleMode?()
    }

    @objc private func refreshClicked() {
        onRefresh?()
    }

    /// Rebuilds the hover card with deterministic single-container layout and returns its exact required height.
    @discardableResult
    func render(state: StateMessage?, width: CGFloat) -> CGFloat {
        for sub in contentContainer.subviews { sub.removeFromSuperview() }

        let innerW = width - padX * 2
        let mode = (state?.settings?.displayMode == "used") ? "used" : "remaining"
        let useDate = (state?.settings?.resetFormat == "date")
        let style = BarStyle.from(state?.settings?.barStyle)
        var y: CGFloat = padTop

        // Single clean header: [Logo] Usage             Left ↑↓   ↻
        let headerH: CGFloat = 18
        let rightX = width - padX

        let logoView = NSImageView(frame: NSRect(x: padX - 1, y: y, width: 18, height: 18))
        logoView.imageScaling = .scaleProportionallyUpOrDown
        logoView.image = logoImage
        contentContainer.addSubview(logoView)

        let brandLbl = NSTextField(labelWithString: "Usage")
        brandLbl.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
        brandLbl.textColor = .labelColor
        brandLbl.frame = NSRect(x: padX + 22, y: y + 1, width: 86, height: 16)
        contentContainer.addSubview(brandLbl)

        let refreshBtn = NSButton(title: "↻", target: self, action: #selector(refreshClicked))
        refreshBtn.isBordered = false
        refreshBtn.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        refreshBtn.contentTintColor = .secondaryLabelColor
        refreshBtn.toolTip = (state?.meta?.refreshing == true) ? "Refreshing…" : formatCompactAgo(state?.meta?.lastUpdated)
        refreshBtn.frame = NSRect(x: rightX - 18, y: y - 1, width: 18, height: 19)
        contentContainer.addSubview(refreshBtn)

        let modeTitle = (mode == "used") ? "Used ↑↓" : "Left ↑↓"
        let modeBtn = NSButton(title: modeTitle, target: self, action: #selector(modeClicked))
        modeBtn.isBordered = false
        modeBtn.alignment = .right
        modeBtn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        modeBtn.contentTintColor = .secondaryLabelColor
        modeBtn.toolTip = "Toggle Remaining / Used"
        modeBtn.frame = NSRect(x: rightX - 18 - 60, y: y, width: 56, height: 18)
        contentContainer.addSubview(modeBtn)

        y += headerH + 9

        // Subtle hairline divider under header
        let sep = NSView(frame: NSRect(x: padX, y: y, width: innerW, height: 1))
        sep.wantsLayer = true
        sep.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.10).cgColor
        contentContainer.addSubview(sep)
        y += 1 + 10

        // Optional error line
        if let err = state?.meta?.error, !err.isEmpty {
            let errLbl = NSTextField(labelWithString: err)
            errLbl.font = NSFont.systemFont(ofSize: 10.5, weight: .medium)
            errLbl.textColor = .systemRed
            errLbl.lineBreakMode = .byTruncatingTail
            errLbl.frame = NSRect(x: padX, y: y, width: innerW, height: 15)
            contentContainer.addSubview(errLbl)
            y += 15 + 7
        }

        let groups = state?.usage?.groups ?? []
        let flatItems: [(group: UsageGroup, bucket: UsageBucket)] = groups.flatMap { g in
            orderedBuckets(g.buckets).map { (g, $0) }
        }

        if flatItems.isEmpty {
            let empty = NSTextField(labelWithString: "Loading quota…")
            empty.font = NSFont.systemFont(ofSize: 11.5)
            empty.textColor = .secondaryLabelColor
            empty.frame = NSRect(x: padX, y: y, width: innerW, height: 18)
            contentContainer.addSubview(empty)
            y += 18
        } else {
            let pctW: CGFloat = 36
            let leftAvailW = innerW - pctW - 6

            for (idx, item) in flatItems.enumerated() {
                if idx > 0 { y += itemGap }

                let gShort = resolveGroupDisplayName(item.group)
                let winText = item.bucket.window == "weekly"
                    ? "\(gShort) Weekly"
                    : (item.bucket.window == "5h" ? "\(gShort) 5h" : "\(gShort) \(item.bucket.name)")

                let resetText = useDate
                    ? " · resets \(formatResetShort(item.bucket.reset_time))"
                    : " · resets in \(formatCompactCountdown(item.bucket.reset_time))"

                let attr = NSMutableAttributedString(
                    string: winText,
                    attributes: [
                        .font: NSFont.systemFont(ofSize: 11.5, weight: .semibold),
                        .foregroundColor: NSColor.labelColor,
                    ]
                )
                attr.append(NSAttributedString(
                    string: resetText,
                    attributes: [
                        .font: NSFont.monospacedDigitSystemFont(ofSize: 10.5, weight: .regular),
                        .foregroundColor: NSColor.secondaryLabelColor,
                    ]
                ))

                let leftBtn = NSButton(title: "", target: self, action: #selector(resetFormatClicked))
                leftBtn.isBordered = false
                leftBtn.alignment = .left
                leftBtn.lineBreakMode = .byTruncatingTail
                leftBtn.attributedTitle = attr
                leftBtn.toolTip = "Click to toggle time left / reset date"
                leftBtn.frame = NSRect(x: padX, y: y - 1, width: leftAvailW, height: textRowH + 2)
                contentContainer.addSubview(leftBtn)

                let frac = (mode == "used") ? item.bucket.used_fraction : item.bucket.remaining_fraction
                let pctNum = Int((frac * 100.0).rounded())
                let pctLbl = NSTextField(labelWithString: "\(pctNum)%")
                pctLbl.alignment = .right
                pctLbl.font = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)
                pctLbl.textColor = .labelColor
                pctLbl.frame = NSRect(x: padX + innerW - pctW, y: y, width: pctW, height: textRowH)
                contentContainer.addSubview(pctLbl)

                y += textRowH + barGap

                let bar = UsageBarView(frame: NSRect(x: padX, y: y, width: innerW, height: barH))
                bar.fraction = frac
                bar.fillColor = healthColor(remaining: item.bucket.remaining_fraction, style: style, limits: state?.limits)
                contentContainer.addSubview(bar)

                y += barH
            }
        }

        y += padBottom
        let totalH = ceil(y)
        let fullRect = NSRect(x: 0, y: 0, width: width, height: totalH)
        self.frame = fullRect
        fx.frame = fullRect
        contentContainer.frame = fullRect
        return totalH
    }
}

final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

// MARK: - App Controller

@MainActor
final class WidgetController: NSObject, NSApplicationDelegate {
    private let defaultHudSize = NSSize(width: 122, height: 32)
    private var hudSize = NSSize(width: 122, height: 32)
    private let popoverWidthRelative: CGFloat = 286
    private let popoverWidthDate: CGFloat = 316
    private var customPopoverWidth: CGFloat?

    private var activePopoverWidth: CGFloat {
        let minW = CGFloat(currentState?.limits?.popoverMinWidth ?? 236)
        let maxW = CGFloat(currentState?.limits?.popoverMaxWidth ?? 440)
        if let custom = customPopoverWidth {
            return max(minW, min(maxW, custom))
        }
        let base = (currentState?.settings?.resetFormat == "date") ? popoverWidthDate : popoverWidthRelative
        return max(base, hudSize.width)
    }

    // Interior safe margins inside Antigravity's window (keeps clear of macOS title bar / edges)
    private let insetLeft: CGFloat = 12
    private let insetRight: CGFloat = 12
    private let insetBottom: CGFloat = 12
    private let insetTop: CGFloat = 40

    private var hudPanel: NSPanel!
    private var hudView: HUDCapsuleView!

    private var popoverPanel: NSPanel!
    private var popoverView: PopoverContentView!

    private var currentState: StateMessage?
    // Normalized relative position inside Antigravity's safe interior rect (default: bottom-right)
    private var relPos = SavedPosition(rx: 1.0, ry: 0.0)
    private var hasAppliedSavedPosition = false
    private var hasAppliedSavedSize = false

    private var lastAGFrame: NSRect?
    private var lastReportedVisible: Bool?
    private var isSleeping = false
    private var isUserDragging = false

    private var hudHovered = false
    private var popoverHovered = false
    private var showTimer: Timer?
    private var hideTimer: Timer?
    private var windowTrackTimer: Timer?
    private var windowTrackInterval: TimeInterval = 0
    private var unchangedFrameTicks = 0
    private var liveTickTimer: Timer?

    private let fastTrackInterval: TimeInterval = 0.25
    private let idleTrackInterval: TimeInterval = 1.5
    private let idleBackoffTickThreshold = 8

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupHUD()
        setupPopover()
        setupWorkspaceObservers()
        startStdinReader()
        syncToAntigravityWindow()
    }

    private func setupWorkspaceObservers() {
        let nc = NSWorkspace.shared.notificationCenter
        let wakeNames: [NSNotification.Name] = [
            NSWorkspace.didActivateApplicationNotification,
            NSWorkspace.didDeactivateApplicationNotification,
            NSWorkspace.didHideApplicationNotification,
            NSWorkspace.didUnhideApplicationNotification,
            NSWorkspace.activeSpaceDidChangeNotification,
        ]
        for name in wakeNames {
            nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.unchangedFrameTicks = 0
                    self?.syncToAntigravityWindow()
                }
            }
        }
        let sleepNames: [NSNotification.Name] = [
            NSWorkspace.willSleepNotification,
            NSWorkspace.screensDidSleepNotification,
        ]
        for name in sleepNames {
            nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.isSleeping = true
                    self?.syncToAntigravityWindow()
                }
            }
        }
        let awakeNames: [NSNotification.Name] = [
            NSWorkspace.didWakeNotification,
            NSWorkspace.screensDidWakeNotification,
        ]
        for name in awakeNames {
            nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.isSleeping = false
                    self?.syncToAntigravityWindow()
                }
            }
        }
    }

    private func setWindowTrackTimer(interval: TimeInterval) {
        guard windowTrackTimer == nil || windowTrackInterval != interval else { return }
        windowTrackTimer?.invalidate()
        let t = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.syncToAntigravityWindow()
            }
        }
        t.tolerance = interval >= 1.0 ? 0.35 : 0.08
        windowTrackTimer = t
        windowTrackInterval = interval
    }

    private func stopWindowTrackTimer() {
        windowTrackTimer?.invalidate()
        windowTrackTimer = nil
        windowTrackInterval = 0
        unchangedFrameTicks = 0
    }

    private func startPopoverTickTimer() {
        liveTickTimer?.invalidate()
        let t = Timer.scheduledTimer(withTimeInterval: 15.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.popoverPanel.isVisible else { return }
                self.updatePopoverContentAndFrame()
            }
        }
        t.tolerance = 5.0
        liveTickTimer = t
    }

    private func stopPopoverTickTimer() {
        liveTickTimer?.invalidate()
        liveTickTimer = nil
    }

    private func reportVisibility(_ visible: Bool) {
        guard lastReportedVisible != visible else { return }
        lastReportedVisible = visible
        emitAction(["action": "visibility", "visible": visible])
    }

    private func safeInteriorRect(for agFrame: NSRect) -> NSRect {
        let w = max(hudSize.width, agFrame.width - insetLeft - insetRight)
        let h = max(hudSize.height, agFrame.height - insetTop - insetBottom)
        return NSRect(
            x: agFrame.minX + insetLeft,
            y: agFrame.minY + insetBottom,
            width: w,
            height: h
        )
    }

    private func originFromRelative(_ pos: SavedPosition, inside agFrame: NSRect) -> NSPoint {
        let safe = safeInteriorRect(for: agFrame)
        let spanX = max(0, safe.width - hudSize.width)
        let spanY = max(0, safe.height - hudSize.height)
        return NSPoint(
            x: safe.minX + CGFloat(max(0, min(1, pos.rx))) * spanX,
            y: safe.minY + CGFloat(max(0, min(1, pos.ry))) * spanY
        )
    }

    private func clampOrigin(_ pt: NSPoint, inside agFrame: NSRect) -> NSPoint {
        let safe = safeInteriorRect(for: agFrame)
        let maxX = max(safe.minX, safe.maxX - hudSize.width)
        let maxY = max(safe.minY, safe.maxY - hudSize.height)
        return NSPoint(
            x: max(safe.minX, min(maxX, pt.x)),
            y: max(safe.minY, min(maxY, pt.y))
        )
    }

    private func relativeFromOrigin(_ origin: NSPoint, inside agFrame: NSRect) -> SavedPosition {
        let safe = safeInteriorRect(for: agFrame)
        let spanX = max(1, safe.width - hudSize.width)
        let spanY = max(1, safe.height - hudSize.height)
        let rx = max(0.0, min(1.0, Double((origin.x - safe.minX) / spanX)))
        let ry = max(0.0, min(1.0, Double((origin.y - safe.minY) / spanY)))
        return SavedPosition(rx: rx, ry: ry)
    }

    private func syncToAntigravityWindow() {
        let agFront = !isSleeping && AntigravityWindowTracker.isAntigravityFrontmost()
        let agFrame = agFront ? AntigravityWindowTracker.activeAntigravityWindowFrame() : nil

        guard agFront, let frame = agFrame else {
            lastAGFrame = nil
            stopWindowTrackTimer()
            if isUserDragging {
                isUserDragging = false
                hudView.cancelDragIfNeeded()
            }
            if hudPanel.isVisible { hudPanel.orderOut(nil) }
            if popoverPanel.isVisible { hidePopoverImmediately() }
            reportVisibility(false)
            return
        }

        reportVisibility(true)

        let movedOrResized = (lastAGFrame != frame)
        lastAGFrame = frame

        if movedOrResized || isUserDragging {
            unchangedFrameTicks = 0
            setWindowTrackTimer(interval: fastTrackInterval)
        } else {
            unchangedFrameTicks += 1
            if unchangedFrameTicks >= idleBackoffTickThreshold {
                setWindowTrackTimer(interval: idleTrackInterval)
            } else {
                setWindowTrackTimer(interval: fastTrackInterval)
            }
        }

        if !isUserDragging && (movedOrResized || !hudPanel.isVisible) {
            let targetOrigin = originFromRelative(relPos, inside: frame)
            hudPanel.setFrameOrigin(targetOrigin)
            if popoverPanel.isVisible {
                updatePopoverContentAndFrame()
            }
        }

        if !hudPanel.isVisible {
            hudPanel.orderFrontRegardless()
        }
    }

    private func setupHUD() {
        let initialOrigin = NSPoint(x: 200, y: 200)
        hudPanel = NSPanel(
            contentRect: NSRect(origin: initialOrigin, size: hudSize),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        hudPanel.level = .floating
        // Do NOT join all spaces — only appear in the space where Antigravity's window is active
        hudPanel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        hudPanel.isOpaque = false
        hudPanel.backgroundColor = .clear
        hudPanel.hasShadow = true
        hudPanel.hidesOnDeactivate = false
        hudPanel.ignoresMouseEvents = false

        hudView = HUDCapsuleView(frame: NSRect(origin: .zero, size: hudSize), logo: loadOfficialLogoImage())
        hudView.onHoverChange = { [weak self] inside in
            self?.hudHovered = inside
            self?.updateHoverState()
        }
        hudView.onMouseDown = { [weak self] in
            self?.hidePopoverImmediately()
        }
        hudView.onDragMove = { [weak self] proposedOrigin in
            guard let self, let agFrame = self.lastAGFrame ?? AntigravityWindowTracker.activeAntigravityWindowFrame() else { return }
            self.isUserDragging = true
            let clamped = self.clampOrigin(proposedOrigin, inside: agFrame)
            self.hudPanel.setFrameOrigin(clamped)
            self.relPos = self.relativeFromOrigin(clamped, inside: agFrame)
        }
        hudView.onDragEnd = { [weak self] finalOrigin in
            guard let self else { return }
            self.isUserDragging = false
            if let agFrame = self.lastAGFrame ?? AntigravityWindowTracker.activeAntigravityWindowFrame() {
                let clamped = self.clampOrigin(finalOrigin, inside: agFrame)
                self.hudPanel.setFrameOrigin(clamped)
                self.relPos = self.relativeFromOrigin(clamped, inside: agFrame)
                emitAction([
                    "action": "position",
                    "rx": (self.relPos.rx * 10000).rounded() / 10000,
                    "ry": (self.relPos.ry * 10000).rounded() / 10000,
                ])
            }
        }
        hudView.onResizeFrame = { [weak self] proposedFrame in
            guard let self, let agFrame = self.lastAGFrame ?? AntigravityWindowTracker.activeAntigravityWindowFrame() else { return }
            self.isUserDragging = true
            let safe = self.safeInteriorRect(for: agFrame)
            let minW = self.hudView.minSize.width
            let maxW = self.hudView.maxSize.width
            let minH = self.hudView.minSize.height
            let maxH = self.hudView.maxSize.height
            let w = min(safe.width, max(minW, min(maxW, proposedFrame.width)))
            let h = min(safe.height, max(minH, min(maxH, proposedFrame.height)))
            self.hudSize = NSSize(width: w, height: h)
            let clampedOrigin = self.clampOrigin(proposedFrame.origin, inside: agFrame)
            self.hudPanel.setFrame(NSRect(origin: clampedOrigin, size: self.hudSize), display: true)
            self.hudView.invalidateCursorRectsForResize()
            self.relPos = self.relativeFromOrigin(clampedOrigin, inside: agFrame)
        }
        hudView.onResizeEnd = { [weak self] finalFrame in
            guard let self else { return }
            self.isUserDragging = false
            self.hudSize = finalFrame.size
            if let agFrame = self.lastAGFrame ?? AntigravityWindowTracker.activeAntigravityWindowFrame() {
                let clamped = self.clampOrigin(finalFrame.origin, inside: agFrame)
                self.hudPanel.setFrame(NSRect(origin: clamped, size: self.hudSize), display: true)
                self.relPos = self.relativeFromOrigin(clamped, inside: agFrame)
                emitAction([
                    "action": "resize",
                    "width": Int(self.hudSize.width.rounded()),
                    "height": Int(self.hudSize.height.rounded()),
                    "rx": (self.relPos.rx * 10000).rounded() / 10000,
                    "ry": (self.relPos.ry * 10000).rounded() / 10000,
                ])
            }
        }
        hudView.onContextMenu = { [weak self] event in
            self?.showContextMenu(event: event)
        }

        hudPanel.contentView = hudView
    }

    private func setupPopover() {
        popoverPanel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: popoverWidthRelative, height: 150),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        popoverPanel.level = .floating
        popoverPanel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        popoverPanel.isOpaque = false
        popoverPanel.backgroundColor = .clear
        popoverPanel.hasShadow = true
        popoverPanel.hidesOnDeactivate = false
        popoverPanel.alphaValue = 0

        popoverView = PopoverContentView(frame: NSRect(x: 0, y: 0, width: popoverWidthRelative, height: 180), logo: makeUsageMonitorIconImage())
        popoverView.onHoverChange = { [weak self] inside in
            self?.popoverHovered = inside
            self?.updateHoverState()
        }
        popoverView.onToggleResetFormat = { [weak self] in
            let cur = self?.currentState?.settings?.resetFormat ?? "relative"
            emitAction(["action": "set_reset_format", "resetFormat": cur == "date" ? "relative" : "date"])
        }
        popoverView.onToggleMode = { [weak self] in
            let cur = self?.currentState?.settings?.displayMode ?? "remaining"
            emitAction(["action": "set_mode", "mode": cur == "used" ? "remaining" : "used"])
        }
        popoverView.onRefresh = {
            emitAction(["action": "refresh"])
        }
        popoverView.onResizeWidth = { [weak self] nextW in
            guard let self else { return }
            self.customPopoverWidth = nextW
            self.updatePopoverContentAndFrame()
        }
        popoverView.onResizeWidthEnd = { [weak self] finalW in
            guard let self else { return }
            self.customPopoverWidth = finalW
            emitAction(["action": "popover_resize", "width": Int(finalW.rounded())])
        }

        popoverPanel.contentView = popoverView
    }

    private func updateHoverState() {
        guard !isUserDragging, hudPanel.isVisible else { return }
        if hudHovered || popoverHovered {
            hideTimer?.invalidate()
            hideTimer = nil
            if !popoverPanel.isVisible && showTimer == nil {
                // 260ms hover intent delay so clicking/dragging the pill never flashes the popover
                showTimer = Timer.scheduledTimer(withTimeInterval: 0.26, repeats: false) { [weak self] _ in
                    Task { @MainActor [weak self] in
                        self?.showTimer = nil
                        guard let self, !self.isUserDragging, self.hudPanel.isVisible else { return }
                        if self.hudHovered || self.popoverHovered {
                            self.showPopover()
                        }
                    }
                }
            }
        } else {
            showTimer?.invalidate()
            showTimer = nil
            hideTimer?.invalidate()
            hideTimer = Timer.scheduledTimer(withTimeInterval: 0.22, repeats: false) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.hideTimer = nil
                    if self?.hudHovered == false && self?.popoverHovered == false {
                        self?.hidePopoverAnimated()
                    }
                }
            }
        }
    }

    private func updatePopoverContentAndFrame() {
        let w = activePopoverWidth
        let exactH = popoverView.render(state: currentState, width: w)
        let size = NSSize(width: w, height: exactH)

        let hudFrame = hudPanel.frame
        let boundsRect = lastAGFrame ?? (hudPanel.screen ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        let pad: CGFloat = 10
        let gap: CGFloat = 8

        let minX = boundsRect.minX + pad
        let maxX = max(minX, boundsRect.maxX - size.width - pad)
        let minY = boundsRect.minY + pad
        let maxY = boundsRect.maxY - insetTop

        // Never overlap hudFrame: prefer strictly above, then strictly below, then strictly left/right.
        var x: CGFloat
        var y: CGFloat

        let fitsAbove = (hudFrame.maxY + gap + size.height <= maxY)
        let fitsBelow = (hudFrame.minY - gap - size.height >= minY)

        if fitsAbove {
            y = hudFrame.maxY + gap
            x = (hudFrame.midX > boundsRect.midX) ? (hudFrame.maxX - size.width) : hudFrame.minX
            x = max(minX, min(maxX, x))
        } else if fitsBelow {
            y = hudFrame.minY - gap - size.height
            x = (hudFrame.midX > boundsRect.midX) ? (hudFrame.maxX - size.width) : hudFrame.minX
            x = max(minX, min(maxX, x))
        } else {
            // Side placement if the Antigravity window is very short
            let spaceLeft = hudFrame.minX - minX
            if spaceLeft >= size.width + gap {
                x = hudFrame.minX - gap - size.width
            } else {
                x = min(maxX, hudFrame.maxX + gap)
            }
            y = max(minY, min(maxY - size.height, hudFrame.midY - size.height / 2.0))
        }

        popoverPanel.setFrame(NSRect(origin: NSPoint(x: x, y: y), size: size), display: true)
    }

    private func showPopover() {
        updatePopoverContentAndFrame()
        popoverPanel.alphaValue = 0
        popoverPanel.orderFrontRegardless()
        startPopoverTickTimer()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.13
            popoverPanel.animator().alphaValue = 1
        }
    }

    private func hidePopoverAnimated() {
        guard popoverPanel.isVisible else { return }
        stopPopoverTickTimer()
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.11
            popoverPanel.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.popoverPanel.alphaValue < 0.05 else { return }
                self.popoverPanel.orderOut(nil)
            }
        })
    }

    private func hidePopoverImmediately() {
        showTimer?.invalidate()
        showTimer = nil
        hideTimer?.invalidate()
        hideTimer = nil
        stopPopoverTickTimer()
        popoverView.cancelResizeIfNeeded()
        popoverHovered = false
        popoverPanel.orderOut(nil)
        popoverPanel.alphaValue = 0
    }

    private func showContextMenu(event: NSEvent) {
        let menu = NSMenu()
        let mode = currentState?.settings?.displayMode ?? "remaining"

        let refreshItem = NSMenuItem(title: "Refresh Quota Now", action: #selector(menuRefresh), keyEquivalent: "")
        refreshItem.target = self
        menu.addItem(refreshItem)

        menu.addItem(.separator())

        let remItem = NSMenuItem(title: "Show Remaining %", action: #selector(menuModeRemaining), keyEquivalent: "")
        remItem.target = self
        remItem.state = (mode == "remaining") ? .on : .off
        menu.addItem(remItem)

        let usedItem = NSMenuItem(title: "Show Used %", action: #selector(menuModeUsed), keyEquivalent: "")
        usedItem.target = self
        usedItem.state = (mode == "used") ? .on : .off
        menu.addItem(usedItem)

        menu.addItem(.separator())

        let barStyle = BarStyle.from(currentState?.settings?.barStyle)
        let styleClassic = NSMenuItem(title: "Bar Style: Classic", action: #selector(menuStyleClassic), keyEquivalent: "")
        styleClassic.target = self
        styleClassic.state = (barStyle == .classic) ? .on : .off
        menu.addItem(styleClassic)

        let styleMono = NSMenuItem(title: "Bar Style: Monochrome", action: #selector(menuStyleMono), keyEquivalent: "")
        styleMono.target = self
        styleMono.state = (barStyle == .mono) ? .on : .off
        menu.addItem(styleMono)

        menu.addItem(.separator())

        let resetPos = NSMenuItem(title: "Reset Position", action: #selector(menuResetPosition), keyEquivalent: "")
        resetPos.target = self
        menu.addItem(resetPos)

        let resetSize = NSMenuItem(title: "Reset Size", action: #selector(menuResetSize), keyEquivalent: "")
        resetSize.target = self
        menu.addItem(resetSize)

        let hideItem = NSMenuItem(title: "Hide Floating Widget", action: #selector(menuHideWidget), keyEquivalent: "")
        hideItem.target = self
        menu.addItem(hideItem)

        NSMenu.popUpContextMenu(menu, with: event, for: hudView)
    }

    @objc private func menuRefresh() { emitAction(["action": "refresh"]) }
    @objc private func menuModeRemaining() { emitAction(["action": "set_mode", "mode": "remaining"]) }
    @objc private func menuModeUsed() { emitAction(["action": "set_mode", "mode": "used"]) }
    @objc private func menuStyleClassic() { emitAction(["action": "set_bar_style", "barStyle": "classic"]) }
    @objc private func menuStyleMono() { emitAction(["action": "set_bar_style", "barStyle": "mono"]) }
    @objc private func menuResetPosition() {
        relPos = SavedPosition(rx: 1.0, ry: 0.0)
        if let agFrame = lastAGFrame {
            hudPanel.setFrameOrigin(originFromRelative(relPos, inside: agFrame))
        }
        emitAction(["action": "reset_position"])
    }
    @objc private func menuResetSize() {
        hudSize = defaultHudSize
        customPopoverWidth = nil
        let origin = lastAGFrame.map { originFromRelative(relPos, inside: $0) } ?? hudPanel.frame.origin
        hudPanel.setFrame(NSRect(origin: origin, size: hudSize), display: true)
        hudView.invalidateCursorRectsForResize()
        if popoverPanel.isVisible {
            updatePopoverContentAndFrame()
        }
        emitAction(["action": "reset_size"])
    }
    @objc private func menuHideWidget() {
        emitAction(["action": "hide"])
    }

    private func applyState(_ msg: StateMessage) {
        let prevPos = currentState?.settings?.widgetPosition
        let prevSize = currentState?.settings?.widgetSize
        let prevPopW = currentState?.settings?.popoverWidth
        currentState = msg

        hudView.applyLimits(msg.limits)
        popoverView.applyLimits(msg.limits)

        let minW = hudView.minSize.width
        let maxW = hudView.maxSize.width
        let minH = hudView.minSize.height
        let maxH = hudView.maxSize.height
        let minPopW = popoverView.minPopoverW
        let maxPopW = popoverView.maxPopoverW

        if let savedSize = msg.settings?.widgetSize {
            if !hasAppliedSavedSize {
                hudSize = NSSize(
                    width: max(minW, min(maxW, CGFloat(savedSize.width))),
                    height: max(minH, min(maxH, CGFloat(savedSize.height)))
                )
                hasAppliedSavedSize = true
                hudPanel.setFrame(NSRect(origin: hudPanel.frame.origin, size: hudSize), display: true)
                hudView.invalidateCursorRectsForResize()
            }
        } else if prevSize != nil {
            hudSize = defaultHudSize
            hasAppliedSavedSize = true
            hudPanel.setFrame(NSRect(origin: hudPanel.frame.origin, size: hudSize), display: true)
            hudView.invalidateCursorRectsForResize()
        } else if !hasAppliedSavedSize {
            hasAppliedSavedSize = true
        }

        if let savedPopW = msg.settings?.popoverWidth {
            customPopoverWidth = max(minPopW, min(maxPopW, CGFloat(savedPopW)))
        } else if prevPopW != nil {
            customPopoverWidth = nil
        }

        if let pos = msg.settings?.widgetPosition {
            if !hasAppliedSavedPosition {
                relPos = pos
                hasAppliedSavedPosition = true
                if let agFrame = lastAGFrame {
                    hudPanel.setFrameOrigin(originFromRelative(relPos, inside: agFrame))
                }
            }
        } else if prevPos != nil {
            // User clicked Reset Position in sidecar
            relPos = SavedPosition(rx: 1.0, ry: 0.0)
            hasAppliedSavedPosition = true
            if let agFrame = lastAGFrame {
                hudPanel.setFrameOrigin(originFromRelative(relPos, inside: agFrame))
            }
        } else if !hasAppliedSavedPosition {
            hasAppliedSavedPosition = true
        }

        hudView.update(state: msg)
        if popoverPanel.isVisible {
            updatePopoverContentAndFrame()
        }
    }

    private func startStdinReader() {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let decoder = JSONDecoder()
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let msg = try? decoder.decode(StateMessage.self, from: data) else {
                    continue
                }
                Task { @MainActor [weak self] in
                    self?.applyState(msg)
                }
            }
            Task { @MainActor in
                NSApp.terminate(nil)
            }
        }
    }
}

// MARK: - Entry Point

signal(SIGPIPE, SIG_IGN)

if CommandLine.arguments.contains("--check") {
    print("agy-usage-widget ok")
    exit(0)
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let controller = WidgetController()
    app.delegate = controller
    app.run()
}
