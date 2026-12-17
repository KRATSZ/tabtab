import Foundation

enum ConnectionResult: Equatable {
    case success(Int)
    case failed(String, Int?)

    var message: String {
        switch self {
        case .success: return "Connected in %@ ms."
        case .failed(let message, _): return message
        }
    }
}

enum ServiceConnection {
    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(
            _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
        ) { completionHandler(nil) }
    }

    static func test(_ fields: ServiceFields, key: String) async -> ConnectionResult {
        guard let url = fields.endpoint else { return .failed(SettingsFailure.invalidAddress.message, nil) }
        guard !key.trimmed.isEmpty else { return .failed("Enter an API key to test the connection.", nil) }
        let model = fields.model.trimmed
        guard !model.isEmpty else { return .failed("Enter a card model to test the connection.", nil) }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 10
        config.urlCredentialStorage = nil
        config.httpShouldSetCookies = false
        let session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        let start = DispatchTime.now().uptimeNanoseconds
        func elapsed() -> Int { Int((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000) }
        do {
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("Bearer " + key.trimmed, forHTTPHeaderField: "Authorization")
            var payload: [String: Any] = [
                "model": model, "stream": false, "max_tokens": 32,
                "messages": [["role": "user", "content": "Return a JSON object with ok set to true."]],
                "response_format": ["type": "json_object"],
            ]
            if url.host?.lowercased() == "api.deepseek.com" { payload["thinking"] = ["type": "disabled"] }
            request.httpBody = try JSONSerialization.data(withJSONObject: payload)
            let (data, response) = try await session.data(for: request)
            guard let status = (response as? HTTPURLResponse)?.statusCode else {
                return .failed("The service sent an unexpected reply. Check the address and models.", elapsed())
            }
            if let issue = failure(status) { return .failed(issue, elapsed()) }
            guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let choices = json["choices"] as? [[String: Any]],
                  let message = choices.first?["message"] as? [String: Any],
                  let content = message["content"] as? String,
                  (try? JSONSerialization.jsonObject(with: Data(content.utf8))) is [String: Any]
            else { return .failed("The card model didn’t return JSON. Check the model in AI Service.", elapsed()) }
            return .success(elapsed())
        } catch let error as URLError where error.code == .timedOut {
            return .failed("The service took too long to reply. Try again.", elapsed())
        } catch {
            return .failed("Couldn’t reach the AI service. Check the address and your network, then try again.", elapsed())
        }
    }

    private static func failure(_ status: Int) -> String? {
        switch status {
        case 200..<300: return nil
        case 401, 403: return "The AI service rejected the key. Check your API key in Settings → AI Service."
        case 402: return "The AI service requires credits. Check your balance with the provider."
        case 404: return "The service address or model was not found. Check both in AI Service."
        case 429: return "The AI service is limiting requests. Check your quota or try again shortly."
        case 500..<600: return "The AI service is temporarily unavailable. Try again shortly."
        case 400, 422:
            return "The service rejected the card model. Check that it supports JSON output."
        default: return "The service sent an unexpected reply. Check the address and models."
        }
    }
}
