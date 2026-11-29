/**
 * Agent action: verify the applicant's PAN and find their loan application.
 * PAN validation is simulated (format check only), as agreed with Hero FinCorp.
 */
public with sharing class HFC_VerifyPanAction {

    public class Request {
        @InvocableVariable(label='PAN Number' description='The applicant PAN number the user provided, e.g. ABCDE1234F.' required=true)
        public String panNumber;
    }

    public class Response {
        @InvocableVariable(label='PAN Valid' description='True when the PAN is in a valid format (5 letters, 4 digits, 1 letter).')
        public Boolean panValid;
        @InvocableVariable(label='Application Found' description='True when a loan application exists for this PAN.')
        public Boolean applicationFound;
        @InvocableVariable(label='Opportunity Id' description='Id of the loan application (Opportunity). Pass it to the document actions.')
        public String opportunityId;
        @InvocableVariable(label='Application Name' description='Name of the loan application.')
        public String applicationName;
        @InvocableVariable(label='Applicant Name' description='Applicant (account) name on the loan application.')
        public String applicantName;
        @InvocableVariable(label='Aadhaar Status' description='Current Aadhaar document status.')
        public String aadhaarStatus;
        @InvocableVariable(label='RC Status' description='Current RC document status.')
        public String rcStatus;
        @InvocableVariable(label='Checklist Status' description='Document checklist status: Pending, In Progress or Complete.')
        public String checklistStatus;
        @InvocableVariable(label='Next Document' description='The next document to ask for (Aadhaar or RC), blank when the checklist is complete.')
        public String nextDocument;
        @InvocableVariable(label='Message' description='Summary of the result to relay to the user.')
        public String message;
    }

    @InvocableMethod(label='HFC: Verify PAN and Find Loan Application'
        description='Validates the applicant PAN and finds the matching loan application (Opportunity) with its document checklist.'
        category='HFC Document Collection')
    public static List<Response> verify(List<Request> requests) {
        List<Response> out = new List<Response>();
        for (Request req : requests) {
            Response r = new Response();
            String pan = HFC_DocAgentService.normalisePan(req.panNumber);
            r.panValid = HFC_DocAgentService.isValidPanFormat(pan);
            r.applicationFound = false;
            if (!r.panValid) {
                r.message = 'The PAN "' + pan + '" is not in a valid format. A PAN has 5 letters, 4 digits and 1 letter, e.g. ABCDE1234F.';
                out.add(r);
                continue;
            }
            Opportunity opp = HFC_DocAgentService.findByPan(pan);
            if (opp == null) {
                r.message = 'PAN ' + pan + ' is validated, but no loan application was found for it.';
                out.add(r);
                continue;
            }
            r.applicationFound = true;
            r.opportunityId = opp.Id;
            r.applicationName = opp.Name;
            r.applicantName = opp.Account?.Name;
            r.aadhaarStatus = String.isBlank(opp.Aadhaar_Status__c) ? 'Pending' : opp.Aadhaar_Status__c;
            r.rcStatus = String.isBlank(opp.RC_Status__c) ? 'Pending' : opp.RC_Status__c;
            r.checklistStatus = HFC_DocAgentService.checklistFor(r.aadhaarStatus, r.rcStatus);
            r.nextDocument = HFC_DocAgentService.nextDocument(r.aadhaarStatus, r.rcStatus);
            r.message = 'PAN ' + pan + ' is validated. Loan application: ' + opp.Name
                + (r.applicantName == null ? '' : ' for ' + r.applicantName) + '. '
                + (r.nextDocument == null ? 'All documents are already collected.' : 'Next document needed: ' + r.nextDocument + '.');
            out.add(r);
        }
        return out;
    }
}
