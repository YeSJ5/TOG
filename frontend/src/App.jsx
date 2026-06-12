import { Route, Routes } from "react-router-dom";
import { useState, Component } from "react";
import HomePage from "./pages/HomePage";
import HostDashboardPage from "./pages/HostDashboardPage";
import ListenerJoinPage from "./pages/ListenerJoinPage";
import LiveSessionPage from "./pages/LiveSessionPage";

class ErrorBoundary extends Component {
  state = { hasError: false, error: null };

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, info) {
    console.error("App ErrorBoundary caught:", error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div style={{ padding: "20px", textAlign: "center", color: "red" }}>
          <h2>Something went wrong</h2>
          <pre style={{ textAlign: "left", background: "#fee", padding: "10px" }}>
            {this.state.error?.message || this.state.error}
            <br />
            {this.state.error?.stack}
          </pre>
          <button onClick={() => window.location.reload()}>Reload</button>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <ErrorBoundary>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/host" element={<HostDashboardPage />} />
        <Route path="/join" element={<ListenerJoinPage />} />
        <Route path="/join/:roomId" element={<ListenerJoinPage />} />
        <Route path="/listen/:roomId" element={<LiveSessionPage />} />
        <Route path="/session/:roomId" element={<LiveSessionPage />} />
      </Routes>
    </ErrorBoundary>
  );
}
