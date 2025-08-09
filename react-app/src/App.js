import React, { useMemo, useEffect, useState } from 'react';
import { useTable, useSortBy, useFilters, usePagination } from 'react-table';
import { Field, QueryBuilder, RuleGroupType } from 'react-querybuilder';
import 'react-querybuilder/dist/query-builder.css';
import './App.css';
import { useSecurityStore } from './store/securityStore';
import { useChatStore } from './store/chatStore';
import ChatView from './components/ChatView';

function App() {
  // Get state and actions from Zustand store
  const {
    prompt,
    sidebarOpen,
    queryBuilderOpen,
    darkMode,
    query,
    filteredData,
    isLoading,
    error,
    setPrompt,
    setSidebarOpen,
    setQueryBuilderOpen,
    setQuery,
    toggleDarkMode,
    initializeDarkMode,
    clearPrompt,
    toggleSidebar,
    toggleQueryBuilder
  } = useSecurityStore();

  // State to force QueryBuilder remount
  const [queryBuilderKey, setQueryBuilderKey] = useState(0);

  // Get chat store actions
  const { sendMessage, clearMessages, setQueryUpdateCallback } = useChatStore();
  
  // Initialize dark mode on component mount
  useEffect(() => {
    initializeDarkMode();
  }, [initializeDarkMode]);

  // Set up chat query update callback
  useEffect(() => {
    setQueryUpdateCallback((newQuery) => {
      console.log('🔄 Updating QueryBuilder from chat:', newQuery);
      setQuery(newQuery);
      // Force QueryBuilder to remount to reflect new state
      setQueryBuilderKey(prev => prev + 1);
    });
  }, [setQueryUpdateCallback, setQuery]);

  // Debug query changes
  useEffect(() => {
    console.log('📊 Query state updated:', query);
  }, [query]);

  // Custom cell renderers for modern table styling
  const StatusCell = ({ value }) => {
    const status = value.toLowerCase();
    return (
      <span className={`status-badge status-${status}`}>
        {value}
      </span>
    );
  };

  const SeverityCell = ({ value }) => {
    const severity = value.toLowerCase();
    return (
      <span className={`severity-badge severity-${severity}`}>
        {value}
      </span>
    );
  };

  const ServiceCell = ({ value }) => {
    return (
      <span className="service-tag">
        {value}
      </span>
    );
  };

  const DependencyCell = ({ value }) => {
    return (
      <span className="dependency-tag">
        {value.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase())}
      </span>
    );
  };

  const TimestampCell = ({ value }) => {
    const date = new Date(value);
    const formatted = date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
    return (
      <div style={{ 
        fontFamily: 'monospace', 
        fontSize: '0.9em',
        color: '#6b7280'
      }}>
        {formatted}
      </div>
    );
  };
  
  // Query builder fields for security analysis
  const fields = [
    { name: 'month', label: 'Month', valueEditorType: 'select', values: [
      { name: '1', label: 'January' },
      { name: '2', label: 'February' },
      { name: '3', label: 'March' },
      { name: '4', label: 'April' },
      { name: '5', label: 'May' },
      { name: '6', label: 'June' },
      { name: '7', label: 'July' },
      { name: '8', label: 'August' },
      { name: '9', label: 'September' },
      { name: '10', label: 'October' },
      { name: '11', label: 'November' },
      { name: '12', label: 'December' }
    ]},
    { name: 'severity', label: 'Severity', valueEditorType: 'select', values: [
      { name: 'Low', label: 'Low' },
      { name: 'Medium', label: 'Medium' },
      { name: 'High', label: 'High' },
      { name: 'Critical', label: 'Critical' }
    ]},
    { name: 'service', label: 'Service', valueEditorType: 'select', values: [
      { name: 's3_bucket', label: 'S3 Bucket' },
      { name: 'ecs_cluster', label: 'ECS Cluster' },
      { name: 'sqs_queue', label: 'SQS Queue' },
      { name: 'sns_topic', label: 'SNS Topic' },
      { name: 'lambda_function', label: 'Lambda Function' },
      { name: 'rds_database', label: 'RDS Database' }
    ]},
    { name: 'dependency', label: 'Dependency', valueEditorType: 'select', values: [
      { name: 'npm_package', label: 'NPM Package' },
      { name: 'pip_package', label: 'Pip Package' },
      { name: 'deepseek_api', label: 'DeepSeek API' },
      { name: 'google_auth', label: 'Google Authentication' },
      { name: 'aws_sdk', label: 'AWS SDK' },
      { name: 'stripe_api', label: 'Stripe API' },
      { name: 'sendgrid_api', label: 'SendGrid API' }
    ]},
    { name: 'status', label: 'Status', valueEditorType: 'select', values: [
      { name: 'Open', label: 'Open' },
      { name: 'Resolved', label: 'Resolved' },
      { name: 'Investigating', label: 'Investigating' },
      { name: 'Closed', label: 'Closed' }
    ]},
    { name: 'issue_type', label: 'Issue Type', valueEditorType: 'text' }
  ];

  // Use filteredData from store instead of local data
  const data = useMemo(() => filteredData, [filteredData]);

  // React Table columns definition
  const columns = useMemo(() => [
    {
      Header: 'Time',
      accessor: 'timestamp',
      Cell: TimestampCell,
      width: 140,
    },
    {
      Header: 'Issue Type',
      accessor: 'issue_type',
      Cell: ({ value }) => (
        <div style={{ fontWeight: '500', color: 'var(--text-primary)' }}>
          {value}
        </div>
      ),
    },
    {
      Header: 'Severity',
      accessor: 'severity',
      Cell: SeverityCell,
      width: 120,
    },
    {
      Header: 'Service',
      accessor: 'service',
      Cell: ServiceCell,
      width: 200,
    },
    {
      Header: 'Dependency',
      accessor: 'dependency',
      Cell: DependencyCell,
      width: 180,
    },
    {
      Header: 'Status',
      accessor: 'status',
      Cell: StatusCell,
      width: 130,
    }
  ], []);

  // React Table instance
  const {
    getTableProps,
    getTableBodyProps,
    headerGroups,
    page,
    prepareRow,
    canPreviousPage,
    canNextPage,
    pageOptions,
    pageCount,
    gotoPage,
    nextPage,
    previousPage,
    setPageSize,
    state: { pageIndex, pageSize },
  } = useTable(
    {
      columns,
      data,
      initialState: { pageIndex: 0, pageSize: 20 },
    },
    useFilters,
    useSortBy,
    usePagination
  );

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!prompt.trim()) return;
    
    const userMessage = prompt.trim();
    clearPrompt();
    
    // Send message through chat system
    await sendMessage(userMessage);
  };

  const handleKeyPress = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  return (
    <div className={`app-container ${darkMode ? 'dark-mode' : ''}`}>
      {/* Sidebar */}
      <aside className={`sidebar ${sidebarOpen ? 'open' : 'closed'}`}>
        <div className="sidebar-header">
          <div className="logo-container">
            <h1 className="sidebar-logo">BALROG</h1>
          </div>
          <button 
            className="new-chat-btn"
            onClick={() => {
              clearPrompt();
              clearMessages();
            }}
          >
            <span className="icon">+</span>
            New chat
          </button>
        </div>
        
        <div className="sidebar-content">
          <div className="chat-history">
            <div className="time-section">
              <h3>Today</h3>
              <div className="chat-item active">
                Security Analysis Dashboard
              </div>
            </div>
            
            <div className="time-section">
              <h3>7 Days</h3>
              <div className="chat-item">
                Network Threat Assessment
              </div>
              <div className="chat-item">
                Vulnerability Scan Results
              </div>
            </div>
            
            <div className="time-section">
              <h3>30 Days</h3>
              <div className="chat-item">
                Malware Detection Report
              </div>
              <div className="chat-item">
                Authentication Log Analysis
              </div>
              <div className="chat-item">
                Firewall Configuration Review
              </div>
              <div className="chat-item">
                Incident Response Planning
              </div>
            </div>
          </div>
        </div>
        
        <div className="sidebar-footer">
          <div className="user-profile">
            <div className="avatar">B</div>
            <span>Security Admin</span>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <main className="main-container">
        {/* Header */}
        <header className="main-header">
          <button 
            className="sidebar-toggle"
            onClick={toggleSidebar}
          >
            ☰
          </button>
          
          {/* Dark Mode Toggle */}
          <div className="header-controls">
            <button 
              className="dark-mode-toggle"
              onClick={toggleDarkMode}
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
            >
              <div className={`toggle-switch ${darkMode ? 'dark' : 'light'}`}>
                <div className="toggle-slider">
                  <span className="toggle-icon">
                    {darkMode ? '🌙' : '☀️'}
                  </span>
                </div>
              </div>
            </button>
          </div>
        </header>

        {/* Top Logo Section - now compact with image */}
        <div className="top-logo-section compact-logo-section">
          <img 
            src={darkMode ? "/balrog_logo_dark.png" : "/balrog_logo.png"} 
            alt="Balrog Logo" 
            className="balrog-logo-img" 
          />
          <h1 className="main-title compact-title">BALROG</h1>
          <p className="main-subtitle compact-subtitle">Intuitive Security</p>
        </div>

        {/* Central Input Section */}
        <div className="central-input-section compact-input-section with-chat">
          <form onSubmit={handleSubmit} className="input-form">
            <div className="input-container chat-mode">
              <input
                type="text"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyPress={handleKeyPress}
                placeholder="Ask BALROG about security issues, generate queries, or analyze threats..."
                className="message-input"
              />
              <div className="input-actions">
                <button type="submit" className="mic-btn" disabled={!prompt.trim()}>
                  🔍
                </button>
              </div>
            </div>
          </form>
        </div>

        {/* Chat View Section */}
        <ChatView />

        {/* Query Builder Section */}
        <div className={`querybuilder-section${queryBuilderOpen ? ' open' : ' closed'}`}>
          {!queryBuilderOpen ? (
            <div className="querybuilder-preview" onClick={() => setQueryBuilderOpen(true)}>
              <h2 className="querybuilder-title">Query Builder</h2>
              <div className="querybuilder-summary">
                {/* Simple summary of the query */}
                {query.rules && query.rules.length > 0 ? (
                  <span>
                    {query.rules.map((rule, idx) => {
                      if (rule.field && rule.value) {
                        return `${rule.field}: ${rule.value}` + (idx < query.rules.length - 1 ? ', ' : '');
                      } else if (rule.rules) {
                        return '[Group] ';
                      }
                      return '';
                    })}
                  </span>
                ) : (
                  <span>No query set</span>
                )}
              </div>
              <button className="querybuilder-handle open" aria-label="Expand Query Builder">
              </button>
            </div>
          ) : (
            <div className="querybuilder-full" onClick={() => setQueryBuilderOpen(false)}>
              <div className="querybuilder-header">
                <h2 className="querybuilder-title">Query Builder</h2>
                <button className="querybuilder-handle close" onClick={() => setQueryBuilderOpen(false)} aria-label="Collapse Query Builder">
                </button>
              </div>
              <div className="querybuilder-container">
                <div onClick={(e) => e.stopPropagation()}>
                  <QueryBuilder
                    key={`querybuilder-${queryBuilderKey}`}
                    fields={fields}
                    query={query}
                    onQueryChange={setQuery}
                    addRuleToNewGroups={true}
                    controlClassnames={{
                      queryBuilder: 'queryBuilder'
                    }}
                  />
                </div>
                <div className="querybuilder-close-bottom">
                  <div 
                    className="querybuilder-handle close-bottom"
                    onClick={() => setQueryBuilderOpen(false)}
                    aria-label="Close Query Builder"
                  >
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Data Grid Section - Now using React Table */}
        <div className="grid-section">
          <h2 className="grid-title">Query Results</h2>
          <div className="grid-container react-table-container">
            <div className="table-wrapper">
              <table {...getTableProps()} className="react-table">
                <thead>
                  {headerGroups.map(headerGroup => {
                    const { key: headerGroupKey, ...headerGroupProps } = headerGroup.getHeaderGroupProps();
                    return (
                      <tr key={headerGroupKey} {...headerGroupProps}>
                        {headerGroup.headers.map(column => {
                          const { key: headerKey, ...headerProps } = column.getHeaderProps(column.getSortByToggleProps());
                          return (
                            <th
                              key={headerKey}
                              {...headerProps}
                              className={column.isSorted ? (column.isSortedDesc ? 'sort-desc' : 'sort-asc') : ''}
                            >
                              {column.render('Header')}
                              <span className="sort-indicator">
                                {column.isSorted
                                  ? column.isSortedDesc
                                    ? ' ▼'
                                    : ' ▲'
                                  : ''}
                              </span>
                            </th>
                          );
                        })}
                      </tr>
                    );
                  })}
                </thead>
                <tbody {...getTableBodyProps()}>
                  {page.map(row => {
                    prepareRow(row);
                    const { key: rowKey, ...rowProps } = row.getRowProps();
                    return (
                      <tr key={rowKey} {...rowProps}>
                        {row.cells.map(cell => {
                          const { key: cellKey, ...cellProps } = cell.getCellProps();
                          return (
                            <td key={cellKey} {...cellProps}>
                              {cell.render('Cell')}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Pagination */}
            <div className="pagination-wrapper">
              <div className="pagination-info">
                Showing {pageIndex * pageSize + 1} to{' '}
                {Math.min((pageIndex + 1) * pageSize, data.length)} of{' '}
                {data.length} results
              </div>
              <div className="pagination-controls">
                <button onClick={() => gotoPage(0)} disabled={!canPreviousPage}>
                  {'<<'}
                </button>
                <button onClick={() => previousPage()} disabled={!canPreviousPage}>
                  Previous
                </button>
                <span className="page-info">
                  Page {pageIndex + 1} of {pageOptions.length}
                </span>
                <button onClick={() => nextPage()} disabled={!canNextPage}>
                  Next
                </button>
                <button onClick={() => gotoPage(pageCount - 1)} disabled={!canNextPage}>
                  {'>>'}
                </button>
              </div>
              <div className="page-size-selector">
                <select
                  value={pageSize}
                  onChange={e => {
                    setPageSize(Number(e.target.value));
                  }}
                >
                  {[10, 20, 30, 40, 50].map(pageSize => (
                    <option key={pageSize} value={pageSize}>
                      Show {pageSize}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        </div>

        {/* Bottom Disclaimer */}
        <div className="bottom-disclaimer">
          <p className="disclaimer">
            AI-generated, for security analysis only
          </p>
        </div>
      </main>
    </div>
  );
}

export default App;
