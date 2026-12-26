import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter as Router, Navigate, Route, Routes } from 'react-router-dom';
import '@patternfly/react-core/dist/styles/base.css';
import App from './app/App';

const root = ReactDOM.createRoot(document.getElementById('root')!);

root.render(
  <React.StrictMode>
    {/* [PLUGIN-SPECIFIC] standalone dev only. The path must match the route prefix. It is not a basename:
        the pages use whole paths, as in the dashboard */}
    <Router>
      <Routes>
        <Route path="/brewet/*" element={<App />} />
        <Route path="*" element={<Navigate to="/brewet" replace />} />
      </Routes>
    </Router>
  </React.StrictMode>,
);
