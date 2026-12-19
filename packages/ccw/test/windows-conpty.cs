using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

internal static class ConPtyTest
{
    [StructLayout(LayoutKind.Sequential)] private struct Coord { public short X, Y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct StartupInfo
    {
        public int cb;
        public string reserved, desktop, title;
        public int x, y, xSize, ySize, xChars, yChars, fill, flags;
        public short show, reserved2Size;
        public IntPtr reserved2, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)] private struct StartupInfoEx { public StartupInfo info; public IntPtr attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public IntPtr process, thread; public int processId, threadId; }

    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CreatePipe(out IntPtr read, out IntPtr write, IntPtr attributes, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern int CreatePseudoConsole(Coord size, IntPtr input, IntPtr output, int flags, out IntPtr console);
    [DllImport("kernel32.dll")] private static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, int flags, IntPtr environment, string workingDirectory, ref StartupInfoEx startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool ReadFile(IntPtr handle, byte[] buffer, int size, out int read, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool WriteFile(IntPtr handle, byte[] buffer, int size, out int written, IntPtr overlapped);
    [DllImport("kernel32.dll")] private static extern uint WaitForSingleObject(IntPtr handle, int milliseconds);
    [DllImport("kernel32.dll")] private static extern bool TerminateProcess(IntPtr handle, int code);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr handle, out int code);

    private const int OutputTimeoutMs = 5000;
    private static readonly Regex ColorCodes = new Regex("\x1B\\[[0-9;]*m");
    private static readonly object Sync = new object();
    private static readonly StringBuilder Output = new StringBuilder();
    private static int position;

    private static void Check(bool ok, string action) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), action); }

    private static void Send(IntPtr input, string keys, params string[] expected)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(keys);
        int written;
        Check(WriteFile(input, bytes, bytes.Length, out written, IntPtr.Zero) && written == bytes.Length, "write input");
        WaitFor(expected);
    }

    private static string ReadText()
    {
        lock (Sync) return ColorCodes.Replace(Output.ToString(), "");
    }

    // 按顺序匹配终端输出
    private static void WaitFor(params string[] expected)
    {
        foreach (string text in expected)
        {
            var timer = Stopwatch.StartNew();
            lock (Sync)
            {
                while (true)
                {
                    int found = ReadText().IndexOf(text, position, StringComparison.Ordinal);
                    if (found >= 0)
                    {
                        position = found + text.Length;
                        break;
                    }
                    long remainingMs = OutputTimeoutMs - timer.ElapsedMilliseconds;
                    if (remainingMs <= 0) throw new TimeoutException("Timed out waiting for " + text);
                    Monitor.Wait(Sync, (int)remainingMs);
                }
            }
        }
    }

    private static void AssertAbsent(params string[] unexpected)
    {
        string output = ReadText();
        foreach (string text in unexpected)
            if (output.Contains(text)) throw new Exception("Unexpected terminal output: " + text);
    }

    private static Coord GetTerminalSize(string scenario)
    {
        switch (scenario)
        {
            case "tiny": return new Coord { X = 13, Y = 10 };
            case "compact": return new Coord { X = 26, Y = 12 };
            case "narrow":
            case "notes":
            case "progress": return new Coord { X = 40, Y = 16 };
            default: return new Coord { X = 120, Y = 30 };
        }
    }

    private static void ReadOutput(IntPtr output)
    {
        byte[] bytes = new byte[4096];
        char[] chars = new char[4096];
        Decoder decoder = Encoding.UTF8.GetDecoder();
        int read;
        while (ReadFile(output, bytes, bytes.Length, out read, IntPtr.Zero) && read > 0)
        {
            int count = decoder.GetChars(bytes, 0, read, chars, 0);
            lock (Sync)
            {
                Output.Append(chars, 0, count);
                Monitor.Pulse(Sync);
            }
        }
    }

    private static void RunScenario(string scenario, IntPtr input)
    {
        switch (scenario)
        {
            case "home":
                WaitFor(new string('═', 62), "██████╗", "╚══╝╚══╝", "Claude Code Workpack", new string('═', 62));
                WaitFor("› 1  安装配置", "安装、更新或配置", "只读查看工具配置", "保留会话和个人文件",
                        "永久删除所选数据", "退出程序", "返回终端", "Enter 确认", "Esc 退出");
                if (!Regex.IsMatch(ReadText(), @"v\d+\.\d+\.\d+")) throw new Exception("Missing package version");
                // ConPTY 可以用两个换行或绝对光标定位跳过空行。
                if (!Regex.IsMatch(ReadText(), @"═{62}(?:\x1b\[3;1H|\r?\n\r?\n) +██████╗") ||
                    !Regex.IsMatch(ReadText(), @"v\d+\.\d+\.\d+(?:\x1b\[12;1H|\r?\n\r?\n) +═{62}"))
                    throw new Exception("Expected one blank line inside each banner rule");
                AssertAbsent("Designed By", "当前环境状态", "主目录", "Node ", new string('═', 63));
                Send(input, "\x1b[B", "› 2  检查状态");
                Send(input, "2", "系统 Windows", "返回主菜单");
                Send(input, "\r", "██████╗", "安装配置");
                Send(input, "q");
                break;
            case "narrow":
                WaitFor("════", "CCW", "Claude Code Workpack", "════", "安装配置", "安装、更新或配置", "退出程序", "返回终端", "Esc 退出");
                AssertAbsent("██████");
                Send(input, "\x1b[F", "› Q  退出程序");
                Send(input, "\x1b");
                break;
            case "compact":
                WaitFor("CCW", "安装配置", "退出程序", "Esc 退出");
                Send(input, "\x1b[A\x1b[A", "› 4  清理数据");
                Send(input, "\x1b");
                break;
            case "tiny":
                WaitFor("安装配置", "退出程序", "Enter Esc");
                Send(input, "\x1b");
                break;
            case "inspection":
                WaitFor("FIRST_ENTRY", "返回主菜单");
                AssertAbsent("LAST_ENTRY");
                Send(input, "\x1b[6~\x1b[6~\x1b[6~\x1b[6~", "LAST_ENTRY");
                Send(input, "\x1b[5~", "FIRST_ENTRY");
                Send(input, "\r");
                break;
            case "selection":
                WaitFor("1  基础配置", "2  Plugins", "3  Skills", "4  附加工具", "EMPTY", "返回主菜单", "P 预览");
                AssertAbsent("╔", "────");
                Send(input, "3", "› [ ] SSRE2");
                Send(input, "1", "› [ ] Claude Code");
                Send(input, " ", "SINGLE");
                Send(input, "a", "ALL", "取消全选");
                for (int i = 0; i < 7; i++) Send(input, "\x1b[B");
                Send(input, "\r");
                break;
            case "settings":
                WaitFor("安装配置");
                Send(input, "\r", "默认语言", "输出风格");
                Send(input, "\x1b[B\r", "英文");
                Send(input, "\x1b[B\r", "查看变更 · 1 项");
                Send(input, "p", "正在检查 · 用户设置");
                Send(input, "\x1b", "x] 默认语言", "英文");
                Send(input, "p", "确认应用");
                Send(input, "\x1b", "输出风格");
                Send(input, "\x1b", "退出程序");
                Send(input, "\x1b");
                break;
            case "suites":
                WaitFor("安装配置");
                Send(input, "\r", "[ ] AMIRC", "学术调研", "[ ] Matt Pocock", "软件工程",
                     "[ ] SSRE2", "科学软件设计与评审", "查看变更 · 0 项", "P 预览");
                Send(input, "p", "请先勾选要操作的项目");
                Send(input, "\x1b[B\x1b[B\r", "x] SSRE2", "1 项 · 含 1 套技能", "放弃本次选择");
                AssertAbsent("选分组", "技能分组", "Enter 编辑", "整套");
                Send(input, "P", "变更预览 · 安装配置", "确认应用", "Esc 返回修改");
                Send(input, "p\x1b", "› [x] SSRE2", "查看变更");
                Send(input, "p", "确认应用");
                Send(input, "\x1b[A\r", "执行进度", "执行中", "Ctrl+C");
                Send(input, "\x03", "运行结果 · 已停止", "返回主菜单");
                Send(input, "\r", "退出程序");
                Send(input, "\x1b[B\r", "系统 Windows", "返回主菜单");
                Send(input, "\r", "退出程序");
                Send(input, "\x1b");
                break;
            case "notes":
                WaitFor("FIRST_NOTE", "←→", "PgUp/PgDn", "查看变更", "返回主菜单");
                Send(input, "\x1b[C", "SECOND_NOTE");
                Send(input, "\x1b[D", "FIRST_NOTE");
                Send(input, "\x1b[6~ ", "ITEM_SELECTED");
                Send(input, "\x1b[F\r");
                break;
            case "progress":
                WaitFor("执行进度", "FIRST_ITEM", "PgUp/PgDn", "Ctrl+C");
                Send(input, "\x1b[F", "LAST_ITEM", "安装失败");
                Send(input, "\x1b[H", "FIRST_ITEM");
                Send(input, "\x03", "运行结果 · 部分完成");
                Send(input, "\x1b[F", "LAST_ITEM");
                Send(input, "\r");
                break;
            case "form":
                WaitFor("FORM_INPUT", "默认模型：", "Fable   ：");
                Send(input, "\x1b[B\r", "NAME_REQUIRED");
                Send(input, "\x1b[200~中文 name\x1b[201~", "中文 name");
                Send(input, "\t", "› Fable");
                Send(input, "\x1b[200~private-token\x1b[201~", "•••••••••••••");
                Send(input, "\r");
                break;
            case "handoff":
                WaitFor("HANDOFF_START");
                Send(input, "\r", "CHILD_READY");
                Send(input, "hello\r", "CHILD_OK", "AFTER_CHILD");
                Send(input, "\x1b[B\r");
                break;
            case "cancel":
                WaitFor("CANCEL_READY");
                Send(input, "typing", "typing");
                Send(input, "\x03");
                break;
            case "waiting":
                WaitFor("WAIT_READY");
                Send(input, "\x1b", "AFTER_WAIT");
                Send(input, "\x1b[B\r");
                break;
            default:
                throw new ArgumentException("Unknown scenario: " + scenario);
        }
        WaitFor(scenario.ToUpperInvariant() + "_DONE");
        if (scenario == "narrow") AssertAbsent("Enter / Esc", "关闭 CCW");
        if (scenario == "compact") AssertAbsent("管理工具", "只读查看", "保留会话", "永久删除", "返回终端");
        if (scenario == "form") AssertAbsent("private-token");
    }

    private static int Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        IntPtr inRead = IntPtr.Zero, inWrite = IntPtr.Zero, outRead = IntPtr.Zero, outWrite = IntPtr.Zero;
        IntPtr console = IntPtr.Zero, attributes = IntPtr.Zero;
        ProcessInfo child = new ProcessInfo();
        try
        {
            if (args.Length != 3) throw new ArgumentException("Expected node executable, fixture path and scenario");
            Check(CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0), "create input pipe");
            Check(CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0), "create output pipe");
            int result = CreatePseudoConsole(GetTerminalSize(args[2]), inRead, outWrite, 0, out console);
            if (result != 0) Marshal.ThrowExceptionForHR(result);
            CloseHandle(inRead); inRead = IntPtr.Zero;
            CloseHandle(outWrite); outWrite = IntPtr.Zero;
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            attributes = Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(attributes, 1, 0, ref size), "initialize attributes");
            Check(UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20016), console, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "set pseudoconsole");
            StartupInfoEx startup = new StartupInfoEx();
            startup.info.cb = Marshal.SizeOf(typeof(StartupInfoEx));
            startup.info.flags = 0x100;
            startup.attributes = attributes;
            StringBuilder command = new StringBuilder("\"" + args[0] + "\" \"" + args[1] + "\" " + args[2]);
            Check(CreateProcessW(args[0], command, IntPtr.Zero, IntPtr.Zero, false, 0x00080000, IntPtr.Zero, null, ref startup, out child), "start fixture");
            Thread reader = new Thread(() => ReadOutput(outRead));
            reader.IsBackground = true;
            reader.Start();

            RunScenario(args[2], inWrite);
            if (WaitForSingleObject(child.process, 5000) != 0) throw new Exception("Fixture did not exit");
            int exitCode;
            Check(GetExitCodeProcess(child.process, out exitCode), "read fixture exit status");
            if (exitCode != (args[2] == "cancel" ? 130 : 0)) throw new Exception("Fixture exited with code " + exitCode);
            Console.WriteLine("PASS: " + args[2]);
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("FAIL: " + error.Message);
            Console.Error.WriteLine(ReadText());
            return 1;
        }
        finally
        {
            if (child.process != IntPtr.Zero)
            {
                if (WaitForSingleObject(child.process, 0) != 0) TerminateProcess(child.process, 1);
                CloseHandle(child.process);
            }
            if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
            if (console != IntPtr.Zero) ClosePseudoConsole(console);
            if (attributes != IntPtr.Zero) { DeleteProcThreadAttributeList(attributes); Marshal.FreeHGlobal(attributes); }
            if (inRead != IntPtr.Zero) CloseHandle(inRead);
            if (inWrite != IntPtr.Zero) CloseHandle(inWrite);
            if (outRead != IntPtr.Zero) CloseHandle(outRead);
            if (outWrite != IntPtr.Zero) CloseHandle(outWrite);
        }
    }
}
