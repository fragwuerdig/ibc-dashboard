import {
    Accordion,
    AccordionContent,
    AccordionItem,
    AccordionTrigger,
} from "@/components/ui/accordion"
import { RELAYERS } from "@/lib/config";
import { useSelectedRelayer } from "@/providers/SelectedRelayerProvider";
import { useState } from "react";

export function RelayerSelector() {

    const { selectedRelayer, setSelectedRelayer } = useSelectedRelayer();
    const [openItem, setOpenItem] = useState<string>("");

    const closeAccordion = () => {
        // Radix rule: if openItem is already undefined, leave it; 
        // otherwise toggle it off by setting undefined
        console.log("open Item before close:", openItem);
        setOpenItem("");
    };

    return (
        <>

            <Accordion
                type="single"
                collapsible
                className="w-full p-3 border rounded-md bg-card"
                value={openItem}
                onValueChange={setOpenItem}
            >

                <AccordionItem value="item-1">
                    <AccordionTrigger
                        className="h-25 md:h-auto lg:h-50 cursor-pointer no-underline"
                        style={{ textDecoration: "none" }}
                    >
                        <div className="flex flex-row h-full items-center gap-10 pointer-events-none">
                            <img
                                src={RELAYERS[selectedRelayer].icon}
                                alt={RELAYERS[selectedRelayer].name}
                                className="h-16 lg:h-full w-auto mr-2 object-contain rounded-full"
                                style={{ maxHeight: "100%" }}
                            />
                            <div>
                                <p className="text-xl text-muted-foreground max-w-md pb-2">Selected Relayer</p>
                                <p className="text-2xl font-semibold">
                                    {RELAYERS[selectedRelayer].name}
                                </p>
                                <p className="hidden md:block lg:block text-sm text-muted-foreground max-w-md">
                                    {RELAYERS[selectedRelayer].description || "No description available."}
                                </p>
                            </div>
                        </div>
                    </AccordionTrigger>
                    <AccordionContent className="flex flex-col gap-4 text-balance">
                        {
                            Object.entries(RELAYERS).filter(([key]) => key !== selectedRelayer).map(([key, relayer]) => (
                                <div key={key} className="pl-20 pr-20" onClick={() => {
                                    setSelectedRelayer(key);
                                    closeAccordion();
                                }}>
                                    <div

                                        className="flex flex-row items-center gap-4 p-2 hover:bg-accent rounded-md cursor-pointer"

                                    >
                                        <img
                                            src={relayer.icon}
                                            alt={relayer.name}
                                            className="h-5 w-5 lg:h-10 lg:w-10 object-contain rounded-full"
                                        />
                                        <div>
                                            <p className="text-lg font-semibold">{relayer.name}</p>
                                        </div>
                                    </div>
                                </div>
                            ))
                        }
                    </AccordionContent>
                </AccordionItem>

            </Accordion>
        </>
    )
}
