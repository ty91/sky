import Darwin
import Foundation
import SkyKit

typealias UDSDaemonStatus = DaemonStatus

struct UDSLocalTokenGrant: Codable, Sendable, Equatable {
    let device: PairedDevice
    let token: String
    let hostId: String
    let hostname: String
    let port: Int
    let endpoint: String
}

enum UDSClientError: Error, LocalizedError, Sendable {
    case socketPathTooLong(String)
    case socketCreationFailed(Int32)
    case connectFailed(Int32, String)
    case ioFailed(String)
    case invalidHTTPResponse(String)
    case unexpectedStatus(expected: Int, actual: Int, body: String)
    case decodingFailed(String)

    var errorDescription: String? {
        switch self {
        case .socketPathTooLong(let path):
            return "Socket path exceeds maximum length: \(path)"
        case .socketCreationFailed(let code):
            return "Failed to create Unix socket: \(Self.errnoMessage(code))"
        case .connectFailed(let code, let path):
            return "Failed to connect to \(path): \(Self.errnoMessage(code))"
        case .ioFailed(let message):
            return message
        case .invalidHTTPResponse(let detail):
            return "Invalid HTTP response: \(detail)"
        case .unexpectedStatus(let expected, let actual, let body):
            if body.isEmpty {
                return "Unexpected HTTP status \(actual) (expected \(expected))"
            }
            return "Unexpected HTTP status \(actual) (expected \(expected)): \(body)"
        case .decodingFailed(let detail):
            return "Failed to decode response: \(detail)"
        }
    }

    private static func errnoMessage(_ code: Int32) -> String {
        String(cString: strerror(code))
    }
}

struct UnixSocketClient: Sendable {
    let socketPath: String
    private let timeoutSeconds: Int

    init(socketPath: String = UnixSocketClient.defaultSocketPath(), timeoutSeconds: Int = 3) {
        self.socketPath = socketPath
        self.timeoutSeconds = timeoutSeconds
    }

    static func defaultSocketPath() -> String {
        let skyHome: String
        if let envHome = ProcessInfo.processInfo.environment["SKY_HOME"], !envHome.isEmpty {
            skyHome = envHome
        } else {
            skyHome = URL(fileURLWithPath: NSHomeDirectory())
                .appendingPathComponent(".sky", isDirectory: true)
                .path
        }
        return URL(fileURLWithPath: skyHome)
            .appendingPathComponent("run", isDirectory: true)
            .appendingPathComponent("skyd.sock", isDirectory: false)
            .path
    }

    func fetchStatus() throws -> UDSDaemonStatus {
        let data = try performJSONRequest(method: "GET", path: "/status", body: nil, expectedStatus: 200)
        return try decode(UDSDaemonStatus.self, from: data)
    }

    func requestRestart() throws {
        _ = try performJSONRequest(method: "POST", path: "/restart", body: nil, expectedStatus: 202)
    }

    func provisionLocalToken(name: String) throws -> UDSLocalTokenGrant {
        struct RequestBody: Encodable {
            let name: String
        }
        let encoded = try JSONEncoder().encode(RequestBody(name: name))
        let data = try performJSONRequest(method: "POST", path: "/host/local-token", body: encoded, expectedStatus: 201)
        return try decode(UDSLocalTokenGrant.self, from: data)
    }

    func createPairingCode(label: String? = nil) throws -> PairingCodeGrant {
        struct RequestBody: Encodable {
            let label: String?
        }
        let encoded: Data?
        if let label, !label.isEmpty {
            encoded = try JSONEncoder().encode(RequestBody(label: label))
        } else {
            encoded = nil
        }
        let data = try performJSONRequest(method: "POST", path: "/host/pairing-codes", body: encoded, expectedStatus: 201)
        return try decode(PairingCodeGrant.self, from: data)
    }

    func listDevices() throws -> [PairedDevice] {
        let data = try performJSONRequest(method: "GET", path: "/host/devices", body: nil, expectedStatus: 200)
        let response = try decode(PairedDevicesResponse.self, from: data)
        return response.devices
    }

    func revokeDevice(id: String) throws -> Bool {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/")
        let encodedId = id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
        let data = try performJSONRequest(method: "DELETE", path: "/host/devices/\(encodedId)", body: nil, expectedStatus: 200)
        let response = try decode(RevokeDeviceResponse.self, from: data)
        return response.revoked
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw UDSClientError.decodingFailed(error.localizedDescription)
        }
    }

    private func performJSONRequest(
        method: String,
        path: String,
        body: Data?,
        expectedStatus: Int
    ) throws -> Data {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw UDSClientError.socketCreationFailed(errno)
        }
        defer {
            Darwin.close(fd)
        }

        var noSigPipe: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        var timeout = timeval(tv_sec: timeoutSeconds, tv_usec: 0)
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8)
        let maxLength = MemoryLayout.size(ofValue: address.sun_path)
        guard pathBytes.count < maxLength else {
            throw UDSClientError.socketPathTooLong(socketPath)
        }
        withUnsafeMutableBytes(of: &address.sun_path) { buffer in
            for (index, byte) in pathBytes.enumerated() {
                buffer[index] = byte
            }
            buffer[pathBytes.count] = 0
        }
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

        let connectResult = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockaddrPointer in
                Darwin.connect(fd, sockaddrPointer, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connectResult == 0 else {
            throw UDSClientError.connectFailed(errno, socketPath)
        }

        var requestHead = "\(method) \(path) HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAccept: application/json\r\n"
        if let body {
            requestHead += "Content-Type: application/json; charset=utf-8\r\nContent-Length: \(body.count)\r\n"
        }
        requestHead += "\r\n"

        var requestBytes = Data(requestHead.utf8)
        if let body {
            requestBytes.append(body)
        }
        try writeAll(fd: fd, data: requestBytes)

        let (statusCode, responseBody) = try readHTTPResponse(fd: fd)
        guard statusCode == expectedStatus else {
            let text = String(data: responseBody, encoding: .utf8) ?? ""
            throw UDSClientError.unexpectedStatus(expected: expectedStatus, actual: statusCode, body: text)
        }
        return responseBody
    }

    private func writeAll(fd: Int32, data: Data) throws {
        try data.withUnsafeBytes { rawBuffer in
            guard let baseAddress = rawBuffer.baseAddress else { return }
            var offset = 0
            while offset < rawBuffer.count {
                let written = Darwin.write(fd, baseAddress.advanced(by: offset), rawBuffer.count - offset)
                if written < 0 {
                    if errno == EINTR {
                        continue
                    }
                    throw UDSClientError.ioFailed(String(cString: strerror(errno)))
                }
                if written == 0 {
                    throw UDSClientError.ioFailed("Socket closed while writing request")
                }
                offset += written
            }
        }
    }

    private func readChunk(fd: Int32) throws -> Data? {
        var buffer = [UInt8](repeating: 0, count: 8192)
        while true {
            let count = Darwin.read(fd, &buffer, buffer.count)
            if count < 0 {
                if errno == EINTR {
                    continue
                }
                throw UDSClientError.ioFailed(String(cString: strerror(errno)))
            }
            if count == 0 {
                return nil
            }
            return Data(buffer[0..<count])
        }
    }

    private func readHTTPResponse(fd: Int32) throws -> (Int, Data) {
        let delimiter = Data([0x0D, 0x0A, 0x0D, 0x0A])
        var buffer = Data()
        var headerEndRange: Range<Data.Index>?

        while headerEndRange == nil {
            guard let chunk = try readChunk(fd: fd) else {
                throw UDSClientError.invalidHTTPResponse("Unexpected EOF before headers completed")
            }
            buffer.append(chunk)
            headerEndRange = buffer.range(of: delimiter)
            if buffer.count > 1_048_576 && headerEndRange == nil {
                throw UDSClientError.invalidHTTPResponse("HTTP response headers too large")
            }
        }

        guard let headerRange = headerEndRange else {
            throw UDSClientError.invalidHTTPResponse("Missing HTTP header terminator")
        }

        let headerData = buffer[..<headerRange.lowerBound]
        var bodyBuffer = Data(buffer[headerRange.upperBound...])

        guard let headerString = String(data: headerData, encoding: .utf8) else {
            throw UDSClientError.invalidHTTPResponse("Response headers are not valid UTF-8")
        }

        let lines = headerString.components(separatedBy: "\r\n")
        guard let statusLine = lines.first else {
            throw UDSClientError.invalidHTTPResponse("Empty HTTP status line")
        }

        let statusParts = statusLine.split(separator: " ", maxSplits: 2)
        guard statusParts.count >= 2, let statusCode = Int(statusParts[1]) else {
            throw UDSClientError.invalidHTTPResponse("Malformed status line: \(statusLine)")
        }

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colonIndex = line.firstIndex(of: ":") else { continue }
            let name = line[..<colonIndex].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colonIndex)...].trimmingCharacters(in: .whitespaces)
            headers[name] = value
        }

        if let transferEncoding = headers["transfer-encoding"],
           transferEncoding.lowercased().contains("chunked") {
            let decoded = try readChunkedBody(fd: fd, initialBuffer: bodyBuffer)
            return (statusCode, decoded)
        }

        if let contentLengthString = headers["content-length"],
           let contentLength = Int(contentLengthString) {
            while bodyBuffer.count < contentLength {
                guard let chunk = try readChunk(fd: fd) else {
                    throw UDSClientError.invalidHTTPResponse("Unexpected EOF before Content-Length reached")
                }
                bodyBuffer.append(chunk)
            }
            return (statusCode, Data(bodyBuffer.prefix(contentLength)))
        }

        while let chunk = try readChunk(fd: fd) {
            bodyBuffer.append(chunk)
        }
        return (statusCode, bodyBuffer)
    }

    private func readChunkedBody(fd: Int32, initialBuffer: Data) throws -> Data {
        let crlf = Data([0x0D, 0x0A])
        var buffer = initialBuffer
        var output = Data()

        while true {
            var lineEnd = buffer.range(of: crlf)
            while lineEnd == nil {
                guard let chunk = try readChunk(fd: fd) else {
                    throw UDSClientError.invalidHTTPResponse("Unexpected EOF while reading chunk size")
                }
                buffer.append(chunk)
                lineEnd = buffer.range(of: crlf)
            }

            guard let sizeLineRange = lineEnd else {
                throw UDSClientError.invalidHTTPResponse("Missing chunk size terminator")
            }

            let sizeLineData = buffer[..<sizeLineRange.lowerBound]
            buffer.removeSubrange(..<sizeLineRange.upperBound)

            guard let rawSizeLine = String(data: sizeLineData, encoding: .ascii) else {
                throw UDSClientError.invalidHTTPResponse("Invalid chunk size encoding")
            }
            let sizeToken = rawSizeLine.split(separator: ";", maxSplits: 1).first?
                .trimmingCharacters(in: .whitespaces) ?? ""
            guard let chunkSize = Int(sizeToken, radix: 16), chunkSize >= 0 else {
                throw UDSClientError.invalidHTTPResponse("Invalid chunk size: \(rawSizeLine)")
            }

            if chunkSize == 0 {
                return output
            }

            let needed = chunkSize + 2
            while buffer.count < needed {
                guard let chunk = try readChunk(fd: fd) else {
                    throw UDSClientError.invalidHTTPResponse("Unexpected EOF while reading chunk payload")
                }
                buffer.append(chunk)
            }

            output.append(buffer.prefix(chunkSize))
            let trailing = buffer.dropFirst(chunkSize).prefix(2)
            guard trailing == crlf else {
                throw UDSClientError.invalidHTTPResponse("Missing CRLF after chunk payload")
            }
            buffer.removeFirst(needed)
        }
    }
}
