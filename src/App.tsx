
import { AppHeader } from "./components/AppHeader"
import { NavProvider } from "./providers/NavProvider"
import AppContent from "./components/AppContent"
import { SelectedRelayerProvider } from "./providers/SelectedRelayerProvider"
import { IndexStatusProvider } from "./providers/IndexStatusProvider"
import { DenomRegistryProvider } from "./providers/DenomRegistryProvider"
import Footer from "./components/Footer"

function App() {
  return (
    <>
      <NavProvider>
        <SelectedRelayerProvider>
          <IndexStatusProvider>
            <DenomRegistryProvider>
            <div className="flex min-h-svh flex-col">
              <AppHeader />
              <div className="flex flex-1 flex-col items-center justify-start w-full pb-30 lg:pl-64 lg:pr-64 pl-2 pr-2">
                <AppContent />
              </div>
              <Footer />
            </div>
            </DenomRegistryProvider>
          </IndexStatusProvider>
        </SelectedRelayerProvider>
      </NavProvider>
    </>
  )
}

export default App