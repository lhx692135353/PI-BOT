import SwiftUI
import UIKit
import PiBotKit

struct LiveDesktopSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let botId: String

    @State private var selectedDeviceId: String?
    @State private var status: LiveDesktopStatusResponse?
    @State private var observation: LiveDesktopObservation?
    @State private var mode: LiveDesktopMode = .companion
    @State private var commandText = ""
    @State private var loading = false
    @State private var error: String?

    private var onlineDevices: [Device] {
        store.devices.filter {
            $0.revokedAt == nil && $0.online && ($0.capabilities.contains("live-desktop-v1") || $0.capabilities.contains("desktop"))
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if onlineDevices.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "desktopcomputer.trianglebadge.exclamationmark")
                                .font(.largeTitle)
                                .foregroundStyle(Palette.muted)
                            Text("没有支持实时桌面的在线 Mac")
                                .font(.headline)
                                .foregroundStyle(Palette.ink)
                            Text("请在 Mac 上打开 Pi Bot 并授予屏幕录制与辅助功能权限。")
                                .font(.subheadline)
                                .foregroundStyle(Palette.muted)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(24)
                    } else {
                        devicePicker
                        modeSection
                        previewSection
                        quickActionsSection
                    }
                    if let error {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(Palette.danger)
                            .padding(.horizontal, 4)
                    }
                }
                .padding(16)
            }
            .background(Palette.paper)
            .navigationTitle("实时桌面助手")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        Task { await refresh(force: true) }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(loading || selectedDeviceId == nil)
                }
            }
            .task {
                _ = try? await store.refreshMe()
                if selectedDeviceId == nil {
                    selectedDeviceId = onlineDevices.first?.id
                }
                await refresh(force: true)
            }
        }
    }

    private var devicePicker: some View {
        HStack {
            Text("目标电脑").font(.subheadline.weight(.medium)).foregroundStyle(Palette.muted)
            Spacer()
            Picker("目标电脑", selection: Binding(
                get: { selectedDeviceId ?? onlineDevices.first?.id ?? "" },
                set: { id in
                    selectedDeviceId = id
                    Task { await refresh(force: true) }
                }
            )) {
                ForEach(onlineDevices) { d in
                    Text(d.label).tag(d.id)
                }
            }
            .pickerStyle(.menu)
        }
        .padding(12)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 12))
    }

    private var modeSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("协作模式").font(.subheadline.weight(.medium)).foregroundStyle(Palette.ink)
                Spacer()
                let paused = (status?.takeover ?? false) || (status?.session.paused ?? false)
                Button(paused ? "恢复控制" : "紧急暂停") {
                    Task { await togglePause(paused: paused) }
                }
                .buttonStyle(.borderedProminent)
                .tint(paused ? .green : .red)
                .controlSize(.small)
            }
            Picker("模式", selection: $mode) {
                ForEach(LiveDesktopMode.allCases) { m in
                    Text(m.label).tag(m)
                }
            }
            .pickerStyle(.segmented)
            .onChange(of: mode) { _, next in
                Task { await applyMode(next) }
            }
        }
        .padding(12)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 12))
    }

    private var previewSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(observation?.app?.isEmpty == false ? "当前应用：\(observation!.app!)" : "桌面预览")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Palette.muted)
                Spacer()
                if let count = observation?.elements?.count, count > 0 {
                    Text("\(count) 个可交互元素")
                        .font(.caption2)
                        .foregroundStyle(Palette.muted)
                }
            }
            if let b64 = observation?.image?.data,
               let data = Data(base64Encoded: b64),
               let img = UIImage(data: data) {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: 10))
            } else {
                RoundedRectangle(cornerRadius: 10)
                    .fill(Palette.chip)
                    .frame(height: 180)
                    .overlay {
                        if loading {
                            ProgressView()
                        } else {
                            Text("点击右上角刷新查看桌面画面")
                                .font(.caption)
                                .foregroundStyle(Palette.muted)
                        }
                    }
            }
        }
        .padding(12)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 12))
    }

    private var quickActionsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("快捷指令（零延迟本地执行）")
                .font(.caption.weight(.medium))
                .foregroundStyle(Palette.muted)
            HStack(spacing: 8) {
                quickButton("上滚", utterance: "scroll up 5")
                quickButton("下滚", utterance: "scroll down 5")
                quickButton("下个标签", utterance: "next tab")
                quickButton("放大", utterance: "zoom in")
            }
            HStack(spacing: 8) {
                TextField("输入快捷指令（如：打开 Safari / scroll down）", text: $commandText)
                    .textFieldStyle(.roundedBorder)
                Button("执行") {
                    let cmd = commandText.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !cmd.isEmpty else { return }
                    commandText = ""
                    Task { await runUtterance(cmd) }
                }
                .buttonStyle(.borderedProminent)
                .disabled(commandText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || loading)
            }
        }
        .padding(12)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 12))
    }

    private func quickButton(_ title: String, utterance: String) -> some View {
        Button(title) {
            Task { await runUtterance(utterance) }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
    }

    private func refresh(force: Bool) async {
        guard let deviceId = selectedDeviceId else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            let st = try await store.liveDesktopStatus(deviceId: deviceId)
            status = st
            mode = st.session.mode
            if st.available {
                observation = try await store.liveDesktopObserve(deviceId: deviceId, force: force)
            }
        } catch {
            self.error = errorText(error)
        }
    }

    private func applyMode(_ next: LiveDesktopMode) async {
        guard let deviceId = selectedDeviceId else { return }
        error = nil
        do {
            _ = try await store.liveDesktopSession(deviceId: deviceId, action: "set_mode", mode: next)
            status = try await store.liveDesktopStatus(deviceId: deviceId)
        } catch {
            self.error = errorText(error)
        }
    }

    private func togglePause(paused: Bool) async {
        guard let deviceId = selectedDeviceId else { return }
        error = nil
        do {
            _ = try await store.liveDesktopSession(
                deviceId: deviceId,
                action: paused ? "resume" : "pause",
                reason: paused ? nil : "iOS 远程紧急暂停"
            )
            status = try await store.liveDesktopStatus(deviceId: deviceId)
        } catch {
            self.error = errorText(error)
        }
    }

    private func runUtterance(_ utterance: String) async {
        guard let deviceId = selectedDeviceId else { return }
        error = nil
        do {
            _ = try await store.liveDesktopAct(deviceId: deviceId, utterance: utterance)
            observation = try await store.liveDesktopObserve(deviceId: deviceId, force: true)
        } catch {
            self.error = errorText(error)
        }
    }
}
