#!/usr/bin/env python3
# Tuval kafesi: ajani Linux Landlock ile kisitlanmis olarak baslatir (yetkisiz; alt sureclere gecer; geri alinamaz).
# Kullanim: python3 -I kafes.py --rw <yol> ... --ro <yol> ... --rf <dosya> ... -- <komut> [arg...]
#   --rw  okuma+yazma+calistirma (klasor agaci)    --ro  okuma+calistirma (klasor agaci ya da dosya)
#   --rf  yalniz okuma (tek dosya; or. Tuval token)  --dene  yalniz Landlock ABI'sini yaz ve cik
# Izin listesinde OLMAYAN her yol (Tuval veri klasoru, tarayici profilleri, ev dizininin geri kalani) erisilemez.
#   --bind-yasak PORT  bu TCP portunda dinleme yasak (Landlock ABI >= 4; Tuval portunu ajan gasp edemesin)
# Ag baglantisi kisitlanmaz. Landlock yoksa (ABI < 1) CALISTIRMAZ: sessizce kafessiz baslatmak guvence yanilsamasi olurdu.
# seccomp: Landlock ABI < 6 Unix soket baglantisini ve sinyalleri kisitlamaz. Olculdu: kafesten
#   `systemd-run --user` (oturum D-Bus'u) ve disaridaki bir Node surecine SIGUSR1 (V8 denetcisi) ile kacilabiliyordu.
#   Bu yuzden AF_UNIX soket OLUSTURMA (socketpair serbest), SIGUSR1 gonderme, TIOCSTI/TIOCLINUX ve io_uring kapatilir.
import ctypes
import os
import stat
import sys

SYS_CREATE, SYS_ADD, SYS_RESTRICT = 444, 445, 446  # tum mimarilerde ayni numaralar
RULE_NET_PORT = 2
NET_BIND_TCP = 1
SCOPE_ABSTRACT_UNIX, SCOPE_SIGNAL = 1, 2  # ABI >= 6
PR_SET_SECCOMP, SECCOMP_MODE_FILTER = 22, 2
EPERM = 1

# (mimari, AUDIT_ARCH, sistem cagrisi numaralari)
ARCHS = {
    'x86_64': (0xC000003E, dict(socket=41, socketpair=53, fcntl=72, kill=62, tkill=200, tgkill=234, rt_sigqueueinfo=129,
                                 rt_tgsigqueueinfo=297, pidfd_send_signal=424, ioctl=16,
                                 io_uring_setup=425, io_uring_enter=426, io_uring_register=427)),
    'aarch64': (0xC00000B7, dict(socket=198, socketpair=199, fcntl=25, kill=129, tkill=130, tgkill=131, rt_sigqueueinfo=138,
                                  rt_tgsigqueueinfo=240, pidfd_send_signal=424, ioctl=29,
                                  io_uring_setup=425, io_uring_enter=426, io_uring_register=427)),
}
AF_UNIX, SIGUSR1, TIOCSTI, TIOCLINUX = 1, 10, 0x5412, 0x541C
F_SETOWN, F_SETSIG, F_SETOWN_EX = 8, 10, 15          # O_ASYNC ile disaridaki surece sinyal yolu (denetimde bulundu)
FIOSETOWN, SIOCSPGRP, FIOASYNC = 0x8901, 0x8902, 0x5452
SOCK_STREAM = 1
SOCK_SEQPACKET = 5
PR_SET_NO_NEW_PRIVS = 38
PR_SET_CHILD_SUBREAPER = 36
RULE_PATH_BENEATH = 1
O_PATH = 0o10000000

EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1 << 0, 1 << 1, 1 << 2, 1 << 3
REMOVE_DIR, REMOVE_FILE, MAKE_CHAR, MAKE_DIR = 1 << 4, 1 << 5, 1 << 6, 1 << 7
MAKE_REG, MAKE_SOCK, MAKE_FIFO, MAKE_BLOCK, MAKE_SYM = 1 << 8, 1 << 9, 1 << 10, 1 << 11, 1 << 12
REFER, TRUNCATE, IOCTL_DEV = 1 << 13, 1 << 14, 1 << 15

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long


class RulesetAttr(ctypes.Structure):
    _fields_ = [('handled_access_fs', ctypes.c_uint64)]


class RulesetAttrNet(ctypes.Structure):
    _fields_ = [('handled_access_fs', ctypes.c_uint64), ('handled_access_net', ctypes.c_uint64)]


class RulesetAttrScoped(ctypes.Structure):
    _fields_ = [('handled_access_fs', ctypes.c_uint64), ('handled_access_net', ctypes.c_uint64),
                ('scoped', ctypes.c_uint64)]


class NetPort(ctypes.Structure):
    _pack_ = 1
    _fields_ = [('allowed_access', ctypes.c_uint64), ('port', ctypes.c_uint64)]


class SockFilter(ctypes.Structure):
    _fields_ = [('code', ctypes.c_uint16), ('jt', ctypes.c_uint8), ('jf', ctypes.c_uint8), ('k', ctypes.c_uint32)]


class SockFprog(ctypes.Structure):
    _fields_ = [('len', ctypes.c_uint16), ('filter', ctypes.POINTER(SockFilter))]


def seccomp_program(machine):
    # Dogrusal BPF: yabanci mimari (or. x86_64 uzerinde int 0x80 ile i386) ve x32 cagrilari da reddedilir.
    if machine not in ARCHS:
        return None
    audit, nr = ARCHS[machine]
    LD, JEQ, JGE, RET = 0x20, 0x15, 0x35, 0x06
    ALLOW, DENY = 0x7FFF0000, 0x00050000 | EPERM
    arg = lambda i: 16 + 8 * i  # dusuk 32 bit (little-endian)
    rules = [('socket', 0, [AF_UNIX]), ('fcntl', 1, [F_SETOWN, F_SETSIG, F_SETOWN_EX]), ('kill', 1, [SIGUSR1]), ('tkill', 1, [SIGUSR1]), ('tgkill', 2, [SIGUSR1]),
             ('rt_sigqueueinfo', 1, [SIGUSR1]), ('rt_tgsigqueueinfo', 2, [SIGUSR1]),
             ('pidfd_send_signal', 1, [SIGUSR1]), ('ioctl', 1, [TIOCSTI, TIOCLINUX, FIOSETOWN, SIOCSPGRP, FIOASYNC]),
             ('io_uring_setup', None, None), ('io_uring_enter', None, None), ('io_uring_register', None, None)]
    prog = [(LD, 0, 0, 4), (JEQ, 1, 0, audit), (RET, 0, 0, DENY), (LD, 0, 0, 0)]
    if machine == 'x86_64':
        prog += [(JGE, 0, 1, 0x40000000), (RET, 0, 0, DENY)]
    # socketpair yalniz baglantili turler (SOCK_STREAM, SOCK_SEQPACKET): SOCK_DGRAM ucu sendto ile disaridaki Unix
    # datagram soketlerine ulasabiliyordu. SEQPACKET cifti bagli: sendto adresi yok sayilir, veri yalniz ese gider (olculdu);
    # Codex MCP sunucularini SEQPACKET ciftiyle baslatir (canli bulgu: kafeste tuval_plan araci hic yuklenmiyordu).
    AND = 0x54
    prog += [(JEQ, 0, 6, nr['socketpair']), (LD, 0, 0, arg(1)), (AND, 0, 0, 0xF), (JEQ, 2, 0, SOCK_STREAM),
             (JEQ, 1, 0, SOCK_SEQPACKET), (RET, 0, 0, DENY)]
    prog += [(RET, 0, 0, ALLOW)]
    for name, ai, vals in rules:
        if ai is None:
            prog += [(JEQ, 0, 1, nr[name]), (RET, 0, 0, DENY)]
            continue
        body = [(LD, 0, 0, arg(ai))]
        for i, v in enumerate(vals):
            body.append((JEQ, len(vals) - i, 0, v))  # eslesirse sondaki DENY'e atla
        body += [(RET, 0, 0, ALLOW), (RET, 0, 0, DENY)]
        prog += [(JEQ, 0, len(body), nr[name])] + body
    prog.append((RET, 0, 0, ALLOW))
    return prog


def install_seccomp(prog):
    arr = (SockFilter * len(prog))(*[SockFilter(*ins) for ins in prog])
    fp = SockFprog(len(prog), ctypes.cast(arr, ctypes.POINTER(SockFilter)))
    if libc.prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.byref(fp), 0, 0) != 0:
        die('seccomp filtresi kurulamadi: ' + os.strerror(ctypes.get_errno()))


class PathBeneath(ctypes.Structure):
    _pack_ = 1
    _fields_ = [('allowed_access', ctypes.c_uint64), ('parent_fd', ctypes.c_int32)]


def abi():
    r = libc.syscall(SYS_CREATE, None, ctypes.c_size_t(0), ctypes.c_uint32(1))  # LANDLOCK_CREATE_RULESET_VERSION
    return r if r > 0 else 0


def handled(v):
    fs = (1 << 13) - 1  # ABI 1
    if v >= 2:
        fs |= REFER
    if v >= 3:
        fs |= TRUNCATE
    if v >= 5:
        fs |= IOCTL_DEV
    return fs


def die(msg, code=126):
    sys.stderr.write('tuval kafes: ' + msg + '\n')
    sys.exit(code)


def torunlar(kok):
    ebeveyn = {}
    for d in os.listdir('/proc'):
        if not d.isdigit():
            continue
        try:
            with open('/proc/' + d + '/stat', 'rb') as f:
                veri = f.read()
            ebeveyn[int(d)] = int(veri[veri.rindex(b')') + 2:].split()[1])
        except (OSError, ValueError, IndexError):
            continue
    sonuc, yigin = set(), [kok]
    while yigin:
        x = yigin.pop()
        for c, pp in ebeveyn.items():
            if pp == x and c not in sonuc:
                sonuc.add(c)
                yigin.append(c)
    return sonuc


def bekci(cocuk):
    import signal
    import time
    # Terminal sinyalleri ajana gider; bekci kapanmaz (SIGHUP/SIGTERM ajana iletilir).
    for sg in (signal.SIGINT, signal.SIGQUIT):
        signal.signal(sg, signal.SIG_IGN)
    for sg in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sg, lambda n, _f: _ilet(cocuk, n))
    durum = None
    while durum is None:
        try:
            p, st = os.waitpid(cocuk, 0)
        except InterruptedError:
            continue
        except ChildProcessError:
            durum = 0
            break
        if p == cocuk:
            durum = st
    ben = os.getpid()
    for _ in range(200):
        kalan = torunlar(ben)
        if not kalan:
            break
        for sg in (signal.SIGSTOP, signal.SIGKILL):
            for x in kalan:
                try:
                    os.kill(x, sg)
                except OSError:
                    pass
        while True:
            try:
                if os.waitpid(-1, os.WNOHANG)[0] == 0:
                    break
            except ChildProcessError:
                break
        time.sleep(0.01)
    else:
        sys.stderr.write('UYARI (kafes): geride kalan kafes surecleri temizlenemedi\n')
    if os.WIFSIGNALED(durum):
        return 128 + os.WTERMSIG(durum)
    return os.WEXITSTATUS(durum) if os.WIFEXITED(durum) else 1


def _ilet(cocuk, n):
    try:
        os.kill(cocuk, n)
    except OSError:
        pass


def main(argv):
    if '--' not in argv and '--dene' not in argv:
        die('kullanim: kafes.py [--rw YOL] [--ro YOL] [--rf DOSYA] -- KOMUT [ARG...]', 2)
    v = abi()
    if '--dene' in argv:
        print(v)
        return 0
    if v < 1:
        die('Landlock bu cekirdekte kullanilamiyor; ajan kafessiz BASLATILMADI.')
    i = argv.index('--')
    opts, cmd = argv[:i], argv[i + 1:]
    if not cmd:
        die('calistirilacak komut yok', 2)
    fs_all = handled(v)
    file_rights = EXECUTE | WRITE_FILE | READ_FILE | (TRUNCATE if v >= 3 else 0) | (IOCTL_DEV if v >= 5 else 0)
    rw = fs_all & ~(MAKE_CHAR | MAKE_BLOCK)
    ro = EXECUTE | READ_FILE | READ_DIR
    rules = []
    yasak = set()
    j = 0
    while j < len(opts):
        flag = opts[j]
        if flag not in ('--rw', '--ro', '--rf', '--bind-yasak') or j + 1 >= len(opts):
            die('bilinmeyen secenek: ' + flag, 2)
        if flag == '--bind-yasak':
            try:
                port = int(opts[j + 1])
                assert 1 <= port <= 65535
            except (ValueError, AssertionError):
                die('gecersiz port: ' + opts[j + 1], 2)
            yasak.add(port)
        else:
            rules.append((flag, opts[j + 1]))
        j += 2
    prog = seccomp_program(os.uname().machine)
    if prog is None:
        die('seccomp filtresi bu mimari icin tanimli degil (' + os.uname().machine + '); ajan kafessiz BASLATILMADI.')
    if yasak and v < 4:
        die('Landlock ABI ' + str(v) + ' TCP portu kisitlayamiyor (ABI >= 4 gerekir); ajan BASLATILMADI.')
    if v >= 6:
        attr = RulesetAttrScoped(fs_all, NET_BIND_TCP if yasak else 0, SCOPE_ABSTRACT_UNIX | SCOPE_SIGNAL)
    elif v >= 4:
        attr = RulesetAttrNet(fs_all, NET_BIND_TCP if yasak else 0)
    else:
        attr = RulesetAttr(fs_all)
    rs = libc.syscall(SYS_CREATE, ctypes.byref(attr), ctypes.c_size_t(ctypes.sizeof(attr)), ctypes.c_uint32(0))
    if rs < 0:
        die('landlock_create_ruleset: ' + os.strerror(ctypes.get_errno()))
    for flag, p in rules:
        try:
            fd = os.open(p, O_PATH | os.O_CLOEXEC)
        except OSError:
            continue  # olmayan yol izin listesine eklenmez (erisilemez kalir)
        try:
            is_dir = stat.S_ISDIR(os.fstat(fd).st_mode)  # acilan tanitici uzerinden (yol yeniden cozulmez)
            access = {'--rw': rw, '--ro': ro, '--rf': READ_FILE}[flag]
            if not is_dir:
                access &= file_rights
            pb = PathBeneath(access, fd)
            if libc.syscall(SYS_ADD, ctypes.c_int(rs), ctypes.c_int(RULE_PATH_BENEATH), ctypes.byref(pb), ctypes.c_uint32(0)) < 0:
                die('landlock_add_rule(' + p + '): ' + os.strerror(ctypes.get_errno()))
        finally:
            os.close(fd)
    if yasak:
        # Landlock izin listesidir: yasak olmayan her port (0 = gecici port dahil) acikca izinlenir.
        for port in range(0, 65536):
            if port in yasak:
                continue
            np_ = NetPort(NET_BIND_TCP, port)
            if libc.syscall(SYS_ADD, ctypes.c_int(rs), ctypes.c_int(RULE_NET_PORT), ctypes.byref(np_), ctypes.c_uint32(0)) < 0:
                die('landlock_add_rule(port ' + str(port) + '): ' + os.strerror(ctypes.get_errno()))
    # Bekci: kafes kurulmadan once catallanir. Ebeveyn kafes DISINDA kalir, alt surec bekcisi (subreaper) olur ve ajan
    # cikinca geride kalan tum torunlari (setsid/cift catal ile arka plana atilanlar dahil) durdurup oldurur. Boylece
    # kafesten artakalan bir surec cikistaki yapilandirma geri yuklemesinden SONRA kanca/ayar yazamaz.
    # Sinir: Landlock ABI < 6'da ajan ayni kullanicidaki bekciye sinyal gonderebilir (ABI >= 6'da sinyal kapsami engeller).
    if os.environ.get('TUVAL_KAFES_BEKCI', '1') != '0':
        if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
            die('alt surec bekcisi ayarlanamadi')
        pid = os.fork()
        if pid > 0:
            os.close(rs)
            return bekci(pid)
    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        die('no_new_privs ayarlanamadi')
    if libc.syscall(SYS_RESTRICT, ctypes.c_int(rs), ctypes.c_uint32(0)) < 0:
        die('landlock_restrict_self: ' + os.strerror(ctypes.get_errno()))
    os.close(rs)
    install_seccomp(prog)
    # Devralinan tum tanimlayicilar (or. disaridaki bir soket) kafese tasinmaz: close_range(3, ~0).
    if libc.syscall(436, ctypes.c_uint(3), ctypes.c_uint(0xFFFFFFFF), ctypes.c_uint(0)) != 0:
        import resource
        os.closerange(3, max(resource.getrlimit(resource.RLIMIT_NOFILE)[1] if resource.getrlimit(resource.RLIMIT_NOFILE)[1] > 0 else 0, 1 << 20))
    os.environ['TUVAL_KAFES'] = '1'
    try:
        os.execvp(cmd[0], cmd)
    except OSError as e:
        die('komut baslatilamadi: ' + cmd[0] + ': ' + e.strerror, 127)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
