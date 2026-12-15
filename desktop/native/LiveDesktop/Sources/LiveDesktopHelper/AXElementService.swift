import AppKit
import ApplicationServices
import Foundation
import LiveDesktopCore

final class AXElementService {
    private var registry: [String: (element: AXUIElement, record: AXElementRecord)] = [:]

    func inspect(targetAppName: String?, mapping: DisplayMapping?, limit: Int = 120) -> (appName: String?, bundleId: String?, pid: Int32?, elements: [AXElementRecord]) {
        guard AXIsProcessTrusted() else {
            return (nil, nil, nil, [])
        }
        let app = resolveApplication(named: targetAppName)
        guard let app else {
            return (nil, nil, nil, [])
        }
        let axApp = AXUIElementCreateApplication(app.processIdentifier)
        var results: [AXElementRecord] = []
        var nextRegistry: [String: (AXUIElement, AXElementRecord)] = [:]
        var visited = 0
        let maxVisited = max(limit * 8, 600)

        var queue: [(AXUIElement, Int)] = []
        if let focusedWindow = copyElementAttribute(axApp, kAXFocusedWindowAttribute as CFString) {
            queue.append((focusedWindow, 0))
        }
        if let windows = copyElementArrayAttribute(axApp, kAXWindowsAttribute as CFString) {
            for win in windows.prefix(3) {
                queue.append((win, 0))
            }
        }
        if queue.isEmpty {
            queue.append((axApp, 0))
        }

        while !queue.isEmpty && results.count < limit && visited < maxVisited {
            let (node, depth) = queue.removeFirst()
            visited += 1
            if depth > 14 { continue }

            let role = copyStringAttribute(node, kAXRoleAttribute as CFString) ?? ""
            let subrole = copyStringAttribute(node, kAXSubroleAttribute as CFString) ?? ""
            // Never read values from secure/password text fields.
            let isSecure = subrole == (kAXSecureTextFieldSubrole as String) || role.lowercased().contains("secure")
            let title = firstNonEmpty([
                copyStringAttribute(node, kAXTitleAttribute as CFString),
                copyStringAttribute(node, kAXDescriptionAttribute as CFString),
                copyStringAttribute(node, kAXHelpAttribute as CFString),
                copyStringAttribute(node, kAXPlaceholderValueAttribute as CFString),
            ])
            let value = isSecure ? nil : copyStringAttribute(node, kAXValueAttribute as CFString).map { String($0.prefix(160)) }
            let enabled = copyBoolAttribute(node, kAXEnabledAttribute as CFString) ?? true
            let frame = copyFrame(node)

            if isInteractiveRole(role) || (!title.isEmpty && frame != nil) {
                if let rect = frame, rect.width >= 4, rect.height >= 4 {
                    let ref = "#\(results.count + 1)"
                    let imageFrame: FrameRect?
                    if let mapping {
                        let p1 = mapping.screenToImage(x: rect.x, y: rect.y)
                        let p2 = mapping.screenToImage(x: rect.x + rect.width, y: rect.y + rect.height)
                        imageFrame = FrameRect(x: p1.x, y: p1.y, width: max(1, p2.x - p1.x), height: max(1, p2.y - p1.y))
                    } else {
                        imageFrame = nil
                    }
                    let rec = AXElementRecord(
                        ref: ref,
                        role: role.isEmpty ? "AXUnknown" : role,
                        title: title.isEmpty ? (value ?? role) : title,
                        value: value,
                        enabled: enabled,
                        frame: rect,
                        imageFrame: imageFrame,
                        appName: app.localizedName,
                        appBundleId: app.bundleIdentifier,
                        pid: app.processIdentifier
                    )
                    results.append(rec)
                    nextRegistry[ref] = (node, rec)
                }
            }

            if let children = copyElementArrayAttribute(node, kAXChildrenAttribute as CFString) {
                for child in children.prefix(40) {
                    queue.append((child, depth + 1))
                }
            }
        }

        registry = nextRegistry
        return (app.localizedName, app.bundleIdentifier, app.processIdentifier, results)
    }

    func find(query: String, role: String?, targetAppName: String?, mapping: DisplayMapping?, limit: Int = 8) -> [AXElementRecord] {
        let snap = inspect(targetAppName: targetAppName, mapping: mapping, limit: 150)
        return snap.elements
            .map { ($0, AXElementRecord.scoreMatch($0, query: query, roleFilter: role)) }
            .filter { $0.1 > 0 }
            .sorted { $0.1 > $1.1 }
            .prefix(max(1, limit))
            .map(\.0)
    }

    func resolve(ref: String) -> (element: AXUIElement, record: AXElementRecord)? {
        guard let entry = registry[ref] else { return nil }
        // Re-verify element is still alive and enabled before acting.
        guard let liveFrame = copyFrame(entry.element), liveFrame.width >= 2, liveFrame.height >= 2 else {
            return nil
        }
        let updated = AXElementRecord(
            ref: entry.record.ref,
            role: entry.record.role,
            title: entry.record.title,
            value: entry.record.value,
            enabled: copyBoolAttribute(entry.element, kAXEnabledAttribute as CFString) ?? entry.record.enabled,
            frame: liveFrame,
            imageFrame: entry.record.imageFrame,
            appName: entry.record.appName,
            appBundleId: entry.record.appBundleId,
            pid: entry.record.pid
        )
        return (entry.element, updated)
    }

    func pressElement(ref: String) -> Bool {
        guard let resolved = resolve(ref: ref) else { return false }
        let err = AXUIElementPerformAction(resolved.element, kAXPressAction as CFString)
        return err == .success
    }

    func focusElement(ref: String) -> Bool {
        guard let resolved = resolve(ref: ref) else { return false }
        let err = AXUIElementSetAttributeValue(resolved.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        return err == .success
    }

    func setElementText(ref: String, text: String) -> Bool {
        guard let resolved = resolve(ref: ref) else { return false }
        let subrole = copyStringAttribute(resolved.element, kAXSubroleAttribute as CFString) ?? ""
        if subrole == (kAXSecureTextFieldSubrole as String) {
            return false
        }
        _ = AXUIElementSetAttributeValue(resolved.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        let err = AXUIElementSetAttributeValue(resolved.element, kAXValueAttribute as CFString, text as CFTypeRef)
        return err == .success
    }

    private func resolveApplication(named name: String?) -> NSRunningApplication? {
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let needle = name.lowercased()
            if let exact = NSWorkspace.shared.runningApplications.first(where: {
                $0.localizedName?.lowercased() == needle || $0.bundleIdentifier?.lowercased() == needle
            }) {
                return exact
            }
            if let partial = NSWorkspace.shared.runningApplications.first(where: {
                $0.localizedName?.lowercased().contains(needle) == true
            }) {
                return partial
            }
        }
        return NSWorkspace.shared.frontmostApplication
    }

    private func isInteractiveRole(_ role: String) -> Bool {
        switch role {
        case "AXButton", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton",
             "AXPopUpButton", "AXComboBox", "AXMenuItem", "AXMenuButton", "AXLink",
             "AXTab", "AXSlider", "AXSearchField", "AXSwitch", "AXRow", "AXCell":
            return true
        default:
            return false
        }
    }

    private func copyStringAttribute(_ el: AXUIElement, _ attr: CFString) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &value) == .success, let value else { return nil }
        if let str = value as? String {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        return nil
    }

    private func copyBoolAttribute(_ el: AXUIElement, _ attr: CFString) -> Bool? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &value) == .success, let value else { return nil }
        if let num = value as? NSNumber { return num.boolValue }
        return nil
    }

    private func copyElementAttribute(_ el: AXUIElement, _ attr: CFString) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &value) == .success, let value else { return nil }
        if CFGetTypeID(value) == AXUIElementGetTypeID() {
            return unsafeBitCast(value, to: AXUIElement.self)
        }
        return nil
    }

    private func copyElementArrayAttribute(_ el: AXUIElement, _ attr: CFString) -> [AXUIElement]? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr, &value) == .success, let arr = value as? [AXUIElement] else {
            return nil
        }
        return arr
    }

    private func copyFrame(_ el: AXUIElement) -> FrameRect? {
        var posVal: CFTypeRef?
        var sizeVal: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posVal) == .success,
              AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeVal) == .success,
              let posVal, let sizeVal,
              CFGetTypeID(posVal) == AXValueGetTypeID(),
              CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(unsafeBitCast(posVal, to: AXValue.self), .cgPoint, &pt),
              AXValueGetValue(unsafeBitCast(sizeVal, to: AXValue.self), .cgSize, &sz) else {
            return nil
        }
        return FrameRect(x: Double(pt.x), y: Double(pt.y), width: Double(sz.width), height: Double(sz.height))
    }

    private func firstNonEmpty(_ items: [String?]) -> String {
        for item in items {
            if let s = item, !s.isEmpty { return s }
        }
        return ""
    }
}
