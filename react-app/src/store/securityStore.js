import { create } from 'zustand';

// Mock data - same as before but moved to store
const mockSecurityData = [
  { 
    timestamp: '2024-07-15T14:23:45Z', 
    issue_type: 'Memory Usage Alert', 
    severity: 'High', 
    service: 'ecs_cluster',
    dependency: 'aws_sdk',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-14T09:15:22Z', 
    issue_type: 'High CPU Utilization', 
    severity: 'Medium', 
    service: 'ecs_cluster',
    dependency: 'npm_package',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-13T16:42:11Z', 
    issue_type: 'Connection Timeout', 
    severity: 'High', 
    service: 'lambda_function',
    dependency: 'deepseek_api',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-12T11:28:33Z', 
    issue_type: 'Disk Space Warning', 
    severity: 'Medium', 
    service: 's3_bucket',
    dependency: 'aws_sdk',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-11T08:45:17Z', 
    issue_type: 'Failed Health Check', 
    severity: 'High', 
    service: 'ecs_cluster',
    dependency: 'pip_package',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-10T15:12:55Z', 
    issue_type: 'SSL Certificate Expiry', 
    severity: 'Critical', 
    service: 'lambda_function',
    dependency: 'google_auth',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-15T10:30:12Z', 
    issue_type: 'Database Connection Pool Exhausted', 
    severity: 'High', 
    service: 'rds_database',
    dependency: 'aws_sdk',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-15T09:45:33Z', 
    issue_type: 'Slow Query Performance', 
    severity: 'Medium', 
    service: 'rds_database',
    dependency: 'pip_package',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-14T16:20:44Z', 
    issue_type: 'Queue Message Backlog', 
    severity: 'High', 
    service: 'sqs_queue',
    dependency: 'aws_sdk',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-14T14:55:21Z', 
    issue_type: 'API Rate Limit Exceeded', 
    severity: 'Medium', 
    service: 'lambda_function',
    dependency: 'stripe_api',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-13T22:10:15Z', 
    issue_type: 'Lambda Function Timeout', 
    severity: 'High', 
    service: 'lambda_function',
    dependency: 'npm_package',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-13T19:35:28Z', 
    issue_type: 'High Memory Usage', 
    severity: 'Medium', 
    service: 'ecs_cluster',
    dependency: 'pip_package',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-12T21:45:50Z', 
    issue_type: 'Security Group Rule Violation', 
    severity: 'Critical', 
    service: 's3_bucket',
    dependency: 'aws_sdk',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-12T18:20:33Z', 
    issue_type: 'Unauthorized API Access Attempt', 
    severity: 'High', 
    service: 'lambda_function',
    dependency: 'google_auth',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-11T15:10:22Z', 
    issue_type: 'Network Latency Spike', 
    severity: 'Medium', 
    service: 'sns_topic',
    dependency: 'sendgrid_api',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-11T12:40:17Z', 
    issue_type: 'Database Backup Failed', 
    severity: 'High', 
    service: 'rds_database',
    dependency: 'aws_sdk',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-10T20:25:45Z', 
    issue_type: 'Container Registry Access Denied', 
    severity: 'Medium', 
    service: 'ecs_cluster',
    dependency: 'npm_package',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-10T17:55:12Z', 
    issue_type: 'Lambda Cold Start Performance', 
    severity: 'Low', 
    service: 'lambda_function',
    dependency: 'deepseek_api',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-09T23:30:18Z', 
    issue_type: 'Auto Scaling Event Triggered', 
    severity: 'Medium', 
    service: 'ecs_cluster',
    dependency: 'aws_sdk',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-09T16:15:40Z', 
    issue_type: 'CloudWatch Alarm Triggered', 
    severity: 'High', 
    service: 's3_bucket',
    dependency: 'pip_package',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-08T14:25:35Z', 
    issue_type: 'DDoS Attack Detected', 
    severity: 'Critical', 
    service: 'sns_topic',
    dependency: 'aws_sdk',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-08T11:50:28Z', 
    issue_type: 'IAM Role Permission Escalation', 
    severity: 'Critical', 
    service: 'lambda_function',
    dependency: 'google_auth',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-07T19:20:15Z', 
    issue_type: 'Data Encryption Key Rotation', 
    severity: 'Medium', 
    service: 'rds_database',
    dependency: 'aws_sdk',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-07T13:45:22Z', 
    issue_type: 'Suspicious Login Activity', 
    severity: 'High', 
    service: 'lambda_function',
    dependency: 'google_auth',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-06T22:10:55Z', 
    issue_type: 'Storage Volume Nearly Full', 
    severity: 'Medium', 
    service: 's3_bucket',
    dependency: 'npm_package',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-06T16:35:44Z', 
    issue_type: 'Certificate Authority Validation Failed', 
    severity: 'High', 
    service: 'lambda_function',
    dependency: 'stripe_api',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-05T20:15:30Z', 
    issue_type: 'Malware Detected in Container', 
    severity: 'Critical', 
    service: 'ecs_cluster',
    dependency: 'pip_package',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-05T14:40:18Z', 
    issue_type: 'Third-party API Integration Failure', 
    severity: 'Medium', 
    service: 'lambda_function',
    dependency: 'deepseek_api',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-04T18:55:27Z', 
    issue_type: 'Backup Storage Quota Exceeded', 
    severity: 'High', 
    service: 's3_bucket',
    dependency: 'aws_sdk',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-04T12:20:15Z', 
    issue_type: 'Intrusion Detection Alert', 
    severity: 'Critical', 
    service: 'ecs_cluster',
    dependency: 'npm_package',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-03T16:30:22Z', 
    issue_type: 'Package Vulnerability Detected', 
    severity: 'High', 
    service: 'lambda_function',
    dependency: 'npm_package',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-03T14:15:33Z', 
    issue_type: 'Outdated Python Package', 
    severity: 'Medium', 
    service: 'ecs_cluster',
    dependency: 'pip_package',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-02T19:45:11Z', 
    issue_type: 'Email Service Rate Limit Hit', 
    severity: 'Medium', 
    service: 'lambda_function',
    dependency: 'sendgrid_api',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-02T11:20:44Z', 
    issue_type: 'Authentication Token Expired', 
    severity: 'Low', 
    service: 'lambda_function',
    dependency: 'google_auth',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-01T22:35:15Z', 
    issue_type: 'Queue Dead Letter Alert', 
    severity: 'High', 
    service: 'sqs_queue',
    dependency: 'aws_sdk',
    status: 'Open'
  }
];

// Helper function to get month number from timestamp
const getMonthFromTimestamp = (timestamp) => {
  const date = new Date(timestamp);
  return (date.getMonth() + 1).toString(); // Return 1-12 as string
};

// Function to evaluate a single rule against a data item
const evaluateRule = (rule, item) => {
  if (!rule.field || !rule.operator || rule.value === undefined || rule.value === '') {
    return true; // Skip invalid or empty rules
  }

  let itemValue;
  
  // Handle special case for month field
  if (rule.field === 'month') {
    itemValue = getMonthFromTimestamp(item.timestamp);
  } else {
    itemValue = item[rule.field];
  }

  if (!itemValue) return false;

  const operator = (rule.operator || '').trim();

  // String comparisons (case-insensitive)
  const ruleValue = String(rule.value).toLowerCase();
  const compareValue = String(itemValue).toLowerCase();

  // Multi-value operators: in / notIn
  if (operator === 'in' || operator === 'notIn') {
    const values = ruleValue.split(',').map(v => v.trim());
    const isIn = values.includes(compareValue);
    return operator === 'in' ? isIn : !isIn;
  }

  switch (operator) {
    case '=':
    case 'equals':
      return compareValue === ruleValue;
    case '!=':
    case 'notEquals':
      return compareValue !== ruleValue;
    case 'contains':
      return compareValue.includes(ruleValue);
    case 'beginsWith':
      return compareValue.startsWith(ruleValue);
    case 'endsWith':
      return compareValue.endsWith(ruleValue);
    case 'null':
      return !itemValue;
    case 'notNull':
      return !!itemValue;
    default:
      return true;
  }
};

// Function to evaluate a rule group (with combinator)
const evaluateRuleGroup = (ruleGroup, item) => {
  if (!ruleGroup.rules || ruleGroup.rules.length === 0) {
    return true;
  }

  const results = ruleGroup.rules.map(rule => {
    if (rule.rules) {
      // It's a nested rule group
      return evaluateRuleGroup(rule, item);
    } else {
      // It's a single rule
      return evaluateRule(rule, item);
    }
  });

  if (ruleGroup.combinator === 'and') {
    return results.every(result => result);
  } else if (ruleGroup.combinator === 'or') {
    return results.some(result => result);
  }

  return true;
};

// Function to filter data based on query
const filterDataByQuery = (data, query) => {
  if (!query || !query.rules || query.rules.length === 0) {
    return data;
  }

  return data.filter(item => evaluateRuleGroup(query, item));
};

// Zustand store
export const useSecurityStore = create((set, get) => {
  const initialQuery = {
    combinator: 'and',
    rules: [
      {
        field: 'month',
        operator: '=',
        value: '7'
      },
      {
        combinator: 'or',
        rules: [
          {
            field: 'severity',
            operator: '=',
            value: 'High'
          },
          {
            field: 'severity',
            operator: '=',
            value: 'Medium'
          }
        ]
      },
      {
        field: 'service',
        operator: '=',
        value: 'ecs_cluster'
      }
    ]
  };

  return {
    // State
    rawData: mockSecurityData,
    query: initialQuery,
    filteredData: filterDataByQuery(mockSecurityData, initialQuery),
    prompt: '',
    sidebarOpen: true,
    queryBuilderOpen: false,
    darkMode: false,
    isLoading: false,
    error: null,

    // Actions
    setQuery: (newQuery) => {
      const { rawData } = get();
      const filtered = filterDataByQuery(rawData, newQuery);
      console.log('Query changed:', { queryRules: newQuery.rules?.length || 0, originalCount: rawData.length, filteredCount: filtered.length });
      set({ query: newQuery, filteredData: filtered });
    },
  
  setPrompt: (prompt) => set({ prompt }),
  
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  
  setQueryBuilderOpen: (open) => set({ queryBuilderOpen: open }),
  
  setDarkMode: (darkMode) => {
    set({ darkMode });
    // Handle localStorage and DOM class
    localStorage.setItem('darkMode', JSON.stringify(darkMode));
    if (darkMode) {
      document.documentElement.classList.add('dark-mode');
    } else {
      document.documentElement.classList.remove('dark-mode');
    }
  },

  initializeDarkMode: () => {
    const savedDarkMode = localStorage.getItem('darkMode');
    let darkMode;
    
    if (savedDarkMode !== null) {
      darkMode = JSON.parse(savedDarkMode);
    } else {
      // Check system preference
      darkMode = window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    
    set({ darkMode });
    if (darkMode) {
      document.documentElement.classList.add('dark-mode');
    } else {
      document.documentElement.classList.remove('dark-mode');
    }
  },

  // Future API integration
  fetchData: async () => {
    set({ isLoading: true, error: null });
    try {
      // TODO: Replace with actual API call
      // const response = await fetch('/api/security-data');
      // const data = await response.json();
      // set({ rawData: data, isLoading: false });
      
      // For now, simulate API call with delay
      await new Promise(resolve => setTimeout(resolve, 1000));
      set({ isLoading: false });
    } catch (error) {
      set({ error: error.message, isLoading: false });
    }
  },

  clearPrompt: () => set({ prompt: '' }),

  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
  
  toggleQueryBuilder: () => set((state) => ({ queryBuilderOpen: !state.queryBuilderOpen })),
  
  toggleDarkMode: () => {
    const currentDarkMode = get().darkMode;
    get().setDarkMode(!currentDarkMode);
  }
  };
}); 