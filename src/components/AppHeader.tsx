import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "./ui/button";
import NodesLogo from "./NodesLogo";
import IndexWarning from "./IndexWarning";
import { useEffect, useState } from "react";
import { useNav } from "@/providers/NavProvider";

export function AppHeader() {
    
    const [darkMode, setDarkMode] = useState(false);
    const { selectableNavItems, selectedNavItem, setSelectedNavKey } = useNav();

    useEffect(() => {
        document.documentElement.classList.toggle("dark", darkMode);
    }, [darkMode]);

    return (
        <>
            {/* Desktop header */}
            <header className="hidden lg:flex w-full border-b bg-background px-64 py-4">
                <div className="container flex items-center justify-between">
                    <div className="flex items-center gap-1">
                        <NodesLogo width={80} />
                        <span>
                            <span className="font-bold">IBC</span>
                            <span className="font-light"> Dashboard</span>
                        </span>
                    </div>

                    <div className="flex items-center sm:justify-between gap-3">


                        {/* Desktop nav */}
                        <ul className="flex flex-row gap-6">
                            {selectableNavItems.map((item) => (
                                <li
                                    key={item.key}
                                    className={`cursor-pointer pb-1 ${
                                        selectedNavItem?.key === item.key
                                            ? "border-b-2 border-primary font-semibold"
                                            : "text-muted-foreground hover:text-foreground"
                                    }`}
                                    onClick={() => setSelectedNavKey(item.key)}
                                >
                                    {item.name}
                                </li>
                            ))}
                        </ul>


                    </div>

                    <div className="flex items-center gap-3">
                        <IndexWarning />
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setDarkMode(!darkMode)}
                            className="inline-flex items-center gap-2"
                        >
                            {darkMode ? "Light" : "Dark"}
                        </Button>
                    </div>
                </div>
            </header>

            {/* Mobile header */}
            <header className="lg:hidden w-full border-b bg-background px-3 py-4">
                <div className=" flex items-center justify-between">
                    <div className="flex items-center gap-1">
                        <NodesLogo width={80} />
                        <span>
                            <span className="font-bold">IBC</span>
                            <span className="font-light"> Dashboard</span>
                        </span>
                    </div>

                    {/* Mobile dropdown */}
                    <div className="flex items-center gap-3">
                        <IndexWarning />
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <button>
                                    <svg
                                        width="24"
                                        height="24"
                                        fill="none"
                                        stroke="currentColor"
                                        strokeWidth="2"
                                    >
                                        <line x1="4" y1="7" x2="20" y2="7" />
                                        <line x1="4" y1="12" x2="20" y2="12" />
                                        <line x1="4" y1="17" x2="20" y2="17" />
                                    </svg>
                                </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-40">
                                {selectableNavItems.map((item) => (
                                    <DropdownMenuItem
                                        key={item.key}
                                        className={`cursor-pointer ${
                                            selectedNavItem?.key === item.key
                                                ? "font-semibold"
                                                : "text-muted-foreground hover:text-foreground"
                                        }`}
                                        onClick={() => setSelectedNavKey(item.key)}
                                    >
                                        {item.name}
                                    </DropdownMenuItem>
                                ))}
                                <div className="border-t mt-1 p-2">
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => setDarkMode(!darkMode)}
                                        className="w-full inline-flex items-center gap-2"
                                    >
                                        {darkMode ? "Light" : "Dark"}
                                    </Button>
                                </div>
                            </DropdownMenuContent>
                        </DropdownMenu>
                    </div>
                </div>
            </header>
        </>
    );
}

