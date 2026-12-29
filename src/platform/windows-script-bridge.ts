import { readFile } from 'fs/promises';

/** Child-process env var holding the JSX path. Kept out of the .vbs source. */
export const WINDOWS_JSX_ENV = 'PSMCP_JSX';

/** Child-process env var holding the UTF-16 result file path. */
export const WINDOWS_RESULT_ENV = 'PSMCP_RESULT';

const DEFAULT_COM_PROG_ID = 'Photoshop.Application';
const COM_PROG_ID_PATTERN = /^Photoshop\.Application(\.\d+)?$/;

/** Photoshop also rejects calls for a moment while it redraws or finishes starting. */
const BUSY_ATTEMPTS = 5;
const BUSY_RETRY_MS = 500;

let comProgIds: string[] = [DEFAULT_COM_PROG_ID];

/**
 * ProgIDs the bridge tries, in order. The unversioned one belongs to whichever
 * Photoshop registered last, and can be missing entirely, so the connection
 * sets the ones that match the install it targets.
 */
export function setWindowsComProgIds(progIds: string[]): void {
  const valid = progIds.filter((progId) => COM_PROG_ID_PATTERN.test(progId));
  comProgIds = valid.length > 0 ? valid : [DEFAULT_COM_PROG_ID];
}

export function getWindowsComProgIds(): string[] {
  return comProgIds;
}

/**
 * ASCII-only cscript bridge, for machines where the PowerShell host does not start.
 * Windows is phasing VBScript out, so it cannot be the only way.
 *
 * cscript prints WScript.Echo with the system ANSI code page, so any non-ASCII
 * Photoshop result (and any non-ASCII temp path inlined into the .vbs file)
 * is corrupted before Node can read it. Paths travel in the process environment
 * (Unicode), and the script body is written as UTF-16 LE by FileSystemObject,
 * which ships with Windows Script Host. Stdout stays ASCII.
 */
export function buildWindowsBridgeScript(): string {
  return `
On Error Resume Next
Dim shell, jsxPath, outFile, photoshopApp, result, jsxForJs
Dim progIds, progId, connected, connectError
Dim attempt, errNumber, errText

' RPC_E_SERVERCALL_RETRYLATER and RPC_E_CALL_REJECTED: a dialog is open or an
' edit is in progress. The script has not run, so sending it again is safe.
Function IsBusy(number)
    IsBusy = (number = &H8001010A Or number = &H80010001)
End Function

Function DescribeError(number, text)
    If text = "" Then text = "COM error 0x" & Hex(number)
    DescribeError = text
End Function

Sub WriteResult(text)
    On Error Resume Next
    Dim fso, stream, writeErr
    ' Err is global. Clear the Photoshop failure that caused this write
    ' before treating a non-zero Err as a file-system failure.
    Err.Clear
    Set fso = CreateObject("Scripting.FileSystemObject")
    Set stream = fso.CreateTextFile(outFile, True, True)
    writeErr = Err.Number
    If writeErr <> 0 Then
        WScript.Echo "ERROR: Failed to write script result (" & writeErr & ")"
        WScript.Quit 1
    End If
    Err.Clear
    stream.Write text
    writeErr = Err.Number
    If writeErr <> 0 Then
        WScript.Echo "ERROR: Failed to write script result (" & writeErr & ")"
        WScript.Quit 1
    End If
    stream.Close
End Sub

Set shell = CreateObject("WScript.Shell")
jsxPath = shell.Environment("PROCESS")("${WINDOWS_JSX_ENV}")
outFile = shell.Environment("PROCESS")("${WINDOWS_RESULT_ENV}")

If jsxPath = "" Or outFile = "" Then
    WScript.Echo "ERROR: Missing Photoshop script paths"
    WScript.Quit 1
End If

progIds = Split("${comProgIds.join(',')}", ",")
connected = False
connectError = ""
For Each progId In progIds
    Err.Clear
    Set photoshopApp = CreateObject(progId)
    If Err.Number = 0 Then
        connected = True
        Exit For
    End If
    If connectError = "" Then connectError = DescribeError(Err.Number, Err.Description)
Next
If Not connected Then
    WriteResult "ERROR: Failed to connect to Photoshop (COM: " & Join(progIds, ", ") & ") - " & connectError
    WScript.Quit 1
End If

jsxForJs = Replace(jsxPath, "\\", "/")
For attempt = 1 To ${BUSY_ATTEMPTS}
    Err.Clear
    result = photoshopApp.DoJavaScript("$.evalFile(new File(""" & jsxForJs & """))")
    errNumber = Err.Number
    errText = Err.Description
    If Not IsBusy(errNumber) Then Exit For
    If attempt < ${BUSY_ATTEMPTS} Then WScript.Sleep ${BUSY_RETRY_MS}
Next

If IsBusy(errNumber) Then
    WriteResult "ERROR: photoshop_busy (COM 0x" & Hex(errNumber) & ")"
    WScript.Quit 1
End If
If errNumber <> 0 Then
    WriteResult "ERROR: " & DescribeError(errNumber, errText)
    WScript.Quit 1
End If

If IsNull(result) Or IsEmpty(result) Then
    result = ""
Else
    result = CStr(result)
End If

WriteResult result
`
    .trim()
    .replace(/\n/g, '\r\n');
}

/** Decode a FileSystemObject Unicode text file (UTF-16 LE, BOM required). */
export function decodeWindowsResultFile(buffer: Buffer): string {
  if (buffer.length === 0) return '';
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  throw new Error('Photoshop script result was not UTF-16 text');
}

export async function readWindowsResultFile(path: string): Promise<string | null> {
  try {
    const buffer = await readFile(path);
    return decodeWindowsResultFile(buffer);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    throw error;
  }
}
