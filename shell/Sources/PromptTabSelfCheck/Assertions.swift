private struct AssertionFailure: Error {}

private var failures: [String] = []
private(set) var passedCases = 0
private(set) var failedCases = 0

func run(_ name: String, _ body: () throws -> Void) {
    failures.removeAll()
    do { try body() }
    catch is AssertionFailure {}
    catch { recordFailure("Unexpected error: \(error)") }
    if failures.isEmpty {
        passedCases += 1
        print("PASS \(name)")
    } else {
        failedCases += 1
        print("FAIL \(name): \(failures.joined(separator: ", "))")
    }
}

func recordFailure(_ message: String, line: UInt = #line) {
    failures.append("line \(line): \(message)")
}

func checkTrue(_ value: @autoclosure () throws -> Bool, line: UInt = #line) {
    do {
        if try !value() { recordFailure("Expected true", line: line) }
    } catch { recordFailure("Unexpected error: \(error)", line: line) }
}

func checkFalse(_ value: @autoclosure () throws -> Bool, line: UInt = #line) {
    checkTrue(try !value(), line: line)
}

func checkEqual<T: Equatable>(_ value: @autoclosure () throws -> T, _ expected: T, line: UInt = #line) {
    checkTrue(try value() == expected, line: line)
}

func checkNil<T>(_ value: @autoclosure () throws -> T?, _ message: String = "", line: UInt = #line) {
    do {
        if try value() != nil { recordFailure("Expected nil. " + message, line: line) }
    } catch { recordFailure("Unexpected error: \(error)", line: line) }
}

func unwrap<T>(_ value: @autoclosure () throws -> T?, line: UInt = #line) throws -> T {
    guard let value = try value() else {
        recordFailure("Expected a value", line: line)
        throw AssertionFailure()
    }
    return value
}

func checkThrows<T>(_ value: @autoclosure () throws -> T, line: UInt = #line,
                    validate: (Error) -> Void = { _ in }) {
    do {
        _ = try value()
        recordFailure("Expected an error", line: line)
    } catch { validate(error) }
}

func checkNotNil<T>(_ value: @autoclosure () throws -> T?, line: UInt = #line) {
    checkTrue(try value() != nil, line: line)
}
