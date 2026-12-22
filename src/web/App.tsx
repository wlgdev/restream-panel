import React, { useEffect, useState } from "react";

import * as api from "./api";
import { Login } from "./pages/Login";
import { Monitor } from "./pages/Monitor";

export function App() {
  const [isAuthenticated, setIsAuthenticated] = useState(!!localStorage.getItem("restream_auth_token"));

  useEffect(() => {
    // Register global auth error handler
    api.setAuthErrorHandler(() => {
      api.clearCredentials();
      setIsAuthenticated(false);
    });
  }, []);

  if (!isAuthenticated) {
    return <Login onLogin={() => setIsAuthenticated(true)} />;
  }

  return <Monitor />;
}
