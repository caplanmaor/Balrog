import { create } from 'zustand';

// FastAPI backend URL
const API_BASE_URL = 'http://localhost:8000';

// Chat store for managing messages and OpenAI integration
export const useChatStore = create((set, get) => ({
  // State
  messages: [],
  isLoading: false,
  error: null,
  onQueryUpdate: null, // Callback function to update query builder
  
  // Actions
  addMessage: (message) => {
    const newMessage = {
      id: Date.now() + Math.random(),
      timestamp: new Date().toISOString(),
      ...message
    };
    
    set((state) => ({
      messages: [...state.messages, newMessage]
    }));
    
    return newMessage;
  },
  
  sendMessage: async (userInput) => {
    if (!userInput.trim()) return;
    
    const { addMessage } = get();
    
    // Add user message
    addMessage({
      type: 'user',
      content: userInput,
      sender: 'user'
    });
    
    // Set loading state
    set({ isLoading: true, error: null });
    
    try {
      // Call FastAPI backend
      const response = await fetch(`${API_BASE_URL}/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: userInput
        })
      });
      
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }
      
      const data = await response.json();
      console.log('🤖 Backend response:', data);
      const aiText = data.text || data.response || "I apologize, but I couldn't generate a response.";
      const backendRules = Array.isArray(data.rules) ? data.rules : [];
      console.log('📋 Backend rules:', backendRules);
      
      // Add AI response message
      addMessage({
        type: 'assistant',
        content: aiText,
        sender: 'balrog'
      });
      
      // If rules were returned, apply them to the query builder and table
      if (backendRules.length > 0) {
        console.log('🔧 Processing backend rules:', backendRules);
        
        // Map backend operators to react-querybuilder compatible ones
        const mappedRules = backendRules.map((rule) => {
          const operatorMap = {
            // Backend operator -> react-querybuilder operator
            'notEquals': '!=',
            'equals': '=',
            'in': 'in',
            'notIn': 'notIn',
            'between': 'between',
            'after': '>',
            'before': '<',
            'contains': 'contains',
            'beginsWith': 'beginsWith',
            'endsWith': 'endsWith'
          };
          
          const normalizedOperator = operatorMap[rule.operator] || rule.operator;
          
          // For react-querybuilder, we need to ensure the rule has the right structure
          const mappedRule = {
            field: rule.field,
            operator: normalizedOperator,
            value: rule.value
          };
          
          console.log('🔄 Mapped rule:', rule, '->', mappedRule);
          return mappedRule;
        });

        const newQuery = {
          combinator: 'and',
          rules: mappedRules,
          id: `query-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`
        };

        console.log('✨ Final query to apply:', newQuery);

        // Call the callback if it exists
        const { onQueryUpdate } = get();
        if (onQueryUpdate) {
          onQueryUpdate(newQuery);
        }
      }

      set({ isLoading: false });
      
    } catch (error) {
      console.error('Backend API Error:', error);
      
      // Add error message
      addMessage({
        type: 'error',
        content: `Sorry, I encountered an error: ${error.message}. Please make sure the backend server is running.`,
        sender: 'system'
      });
      
      set({ isLoading: false, error: error.message });
    }
  },
  
  clearMessages: () => {
    set({ messages: [], error: null });
  },
  
  removeMessage: (messageId) => {
    set((state) => ({
      messages: state.messages.filter(msg => msg.id !== messageId)
    }));
  },

  setQueryUpdateCallback: (callback) => {
    set({ onQueryUpdate: callback });
  },
  
  // Get messages by type
  getUserMessages: () => {
    return get().messages.filter(msg => msg.type === 'user');
  },
  
  getAssistantMessages: () => {
    return get().messages.filter(msg => msg.type === 'assistant');
  }
}));
