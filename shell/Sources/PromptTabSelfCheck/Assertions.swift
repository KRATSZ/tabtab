import Foundation

// Support the subset of XCTest assertions used by this suite on command-line-tools-only Macs.
class XCTestCase {
    func setUpWithError() throws {}
    func tearDownWithError() throws {}
}

private struct AssertionFailure: Error {}
private var failures: [String] = []
private(set) var passedCases = 0
private(set) var failedCases = 0

func XCTFail(_ message: String, line: UInt = #line) {
    failures.append("line \(line): \(message)")
}

func run(_ name: String, _ body: () throws -> Void) {
    failures.removeAll()
    do { try body() } catch is AssertionFailure {} catch { XCTFail("Unexpected error: \(error)") }
    if failures.isEmpty {
        passedCases += 1
        print("PASS \(name)")
    } else {
        failedCases += 1
        print("FAIL \(name): \(failures.joined(separator: ", "))")
    }
}

@MainActor
func runAsync(_ name: String, _ body: @escaping () async throws -> Void) {
    run(name) {
        var result: Result<Void, Error>?
        Task { @MainActor in
            do { try await body(); result = .success(()) }
            catch { result = .failure(error) }
        }
        let deadline = Date().addingTimeInterval(30)
        while result == nil && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        guard let result else { throw POSIXError(.ETIMEDOUT) }
        try result.get()
    }
}

func XCTAssertTrue(_ value: @autoclosure () throws -> Bool, _ message: String = "", line: UInt = #line) {
    do {
        if try !value() { XCTFail("Assertion failed. " + message, line: line) }
    } catch { XCTFail("Unexpected error: \(error)", line: line) }
}

func XCTAssertFalse(_ value: @autoclosure () throws -> Bool, _ message: String = "", line: UInt = #line) {
    XCTAssertTrue(try !value(), message, line: line)
}

func XCTAssertEqual<T: Equatable>(_ value: @autoclosure () throws -> T, _ expected: T, _ message: String = "", line: UInt = #line) {
    XCTAssertTrue(try value() == expected, message, line: line)
}

func XCTAssertNotEqual<T: Equatable>(_ value: T, _ other: T, line: UInt = #line) {
    XCTAssertTrue(value != other, line: line)
}

func XCTAssertGreaterThanOrEqual<T: Comparable>(_ value: T, _ other: T, line: UInt = #line) {
    XCTAssertTrue(value >= other, line: line)
}

func XCTAssertLessThan<T: Comparable>(_ value: T, _ other: T, line: UInt = #line) {
    XCTAssertTrue(value < other, line: line)
}

func XCTAssertNil<T>(_ value: @autoclosure () throws -> T?, _ message: String = "", line: UInt = #line) {
    XCTAssertTrue(try value() == nil, message, line: line)
}

func XCTUnwrap<T>(_ value: T?, _ message: String = "", line: UInt = #line) throws -> T {
    guard let value else {
        XCTFail("Expected a value. " + message, line: line)
        throw AssertionFailure()
    }
    return value
}

func XCTAssertThrowsError<T>(_ value: @autoclosure () throws -> T, line: UInt = #line, validate: (Error) -> Void = { _ in }) {
    do {
        _ = try value()
        XCTFail("Expected an error", line: line)
    } catch { validate(error) }
}
