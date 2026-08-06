import { version } from "../../package.json";

const XIcon = () => (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="size-5">
        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
);

const TelegramIcon = () => (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className="size-5">
        <path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z" />
    </svg>
);

const DAO_URL =
    "https://daodao.zone/dao/terra14gcsk5f4ftyhpztvqxqup4gz25qntd6k5swlv3e5v5pvfrz9tzhq0zyz5m";

const socialLinks = [
    { icon: <XIcon />, href: "https://x.com/luncgoblins", label: "X" },
    { icon: <TelegramIcon />, href: "https://t.me/luncgoblins", label: "Telegram" },
];

export function Footer() {
    return (
        <footer className="w-full border-t mt-auto py-6">
            <div className="mx-auto flex max-w-5xl flex-col items-center gap-4 px-4">
                <div className="flex items-center gap-4">
                    {socialLinks.map((link) => (
                        <a
                            key={link.label}
                            href={link.href}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={link.label}
                            className="flex size-10 items-center justify-center rounded-full border bg-muted/40 text-muted-foreground transition-all duration-150 hover:-translate-y-0.5 hover:border-primary/40 hover:text-primary"
                        >
                            {link.icon}
                        </a>
                    ))}
                </div>

                <div className="flex flex-col items-center gap-1 text-[13px] text-muted-foreground">
                    <span>Powered by</span>
                    <a href={DAO_URL} target="_blank" rel="noopener noreferrer" className="transition-opacity hover:opacity-80">
                        <img src="/blamedao-logo.png" alt="$blame DAO" className="h-14 w-auto object-contain" />
                    </a>
                </div>

                <p className="text-[13px] text-muted-foreground">
                    &copy; {new Date().getFullYear()} IBC Dashboard &middot; v{version}
                </p>
            </div>
        </footer>
    );
}

export default Footer;
