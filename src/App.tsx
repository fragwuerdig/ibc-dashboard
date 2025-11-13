
import { AppHeader } from "./components/AppHeader"
import { NavProvider } from "./providers/NavProvider"
import AppContent from "./components/AppContent"
import { SelectedRelayerProvider } from "./providers/SelectedRelayerProvider"

function App() {
  return (
    <>
      <NavProvider>
        <SelectedRelayerProvider>
          <AppHeader />
          <div className="flex min-h-svh flex-col items-center justify-center width-full lg:pl-64 lg:pr-64 pl-2 pr-2">
            <AppContent />
          </div>
        </SelectedRelayerProvider>
      </NavProvider>
    </>
  )
}

export default App